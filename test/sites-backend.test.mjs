import {aiSettingsAction,readAISettings} from '../worker/ai-settings.js';
import {normalizeEndpoint} from '../worker/ai-endpoints.js';
import {successfulProbe} from './ai-probe-fixture.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,readFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {sqliteBinding,diskBucket} from '../scripts/local-bindings.mjs';
import {createWorker} from '../worker/index.js';
import {workOne,requestAI,parseResponse,checkAIConnection,studyAction,translateResult,retryDelay,queueLegacyTranslations} from '../worker/ai.js';
import {hash} from '../worker/common.js';
import {portableBackup} from '../src/portable-backup.js';
import {dictionaryEntry} from '../worker/dictionary.js';

function fixture(t){
  const directory=mkdtempSync(path.join(tmpdir(),'scribe-sites-test-')),DB=sqliteBinding();
  for (const tag of ['0000_sites_storage','0001_ai_settings','0002_layout_cases']) DB.raw.exec(readFileSync(new URL('../drizzle/'+tag+'.sql',import.meta.url),'utf8'));
  const env={DB,BUCKET:diskBucket(directory),SCRIBE_SIGNING_KEY:'test-only-signing-key-with-32bytes',SITE_OWNER_EMAIL:'owner@test.invalid'};
  const worker=createWorker(()=>new Response('app')),tasks=[];
  const req=async(route,body,headers={})=>worker.fetch(new Request('https://scribe.test'+route,{method:'POST',headers:{'Content-Type':'application/json',...headers},body:JSON.stringify(body)}),env,{waitUntil(p){tasks.push(p);}});
  const call=async(name,body,token,headers)=>{const response=await req('/api/'+name,{...body,...(token?name==='scribe-accounts'?{token}:{libraryKey:token}:{})},headers);return {status:response.status,data:await response.json()};};
  t.after(async()=>{await Promise.allSettled(tasks);DB.raw.close();rmSync(directory,{recursive:true,force:true});});
  return {env,worker,call,req,tasks};
}
async function owner(f){
  const created=await f.call('scribe-accounts',{action:'bootstrap',username:'admin',password:'Test-owner-password-2026' },null,{'oai-authenticated-user-id':'site-owner','oai-authenticated-user-email':'owner@test.invalid'});assert.equal(created.status,200);
  const login=await f.call('scribe-accounts',{action:'login',username:'admin',password:'Test-owner-password-2026'});assert.equal(login.status,200);return login.data.token;
}
async function user(f,root,username){
  const result=await f.call('scribe-accounts',{action:'create',username,password:'Test-member-password-2026'},root);assert.equal(result.status,200);
  const login=await f.call('scribe-accounts',{action:'login',username,password:'Test-member-password-2026'});return {token:login.data.token,user:login.data.user};
}
const post=(worker,env,url,method,body,headers={})=>worker.fetch(new Request(url,{method,headers,...(body?{body}:{} )}),env,{waitUntil(){}});

test('Sites owner initialization is identity-bound, serialized and password-only login remains closed to signup',async t=>{
  const f=fixture(t);assert.equal((await f.call('scribe-accounts',{action:'bootstrap',password:'Test-owner-password-2026'})).status,403);
  const token=await owner(f);
  assert.equal((await f.call('scribe-accounts',{action:'bootstrap',password:'Another-good-password'},null,{'oai-authenticated-user-id':'site-owner','oai-authenticated-user-email':'owner@test.invalid'})).status,409);
  assert.equal((await f.call('scribe-library',{action:'sync',changes:[]})).status,401);
  const row=f.env.DB.raw.prepare('SELECT * FROM accounts').get();assert.notEqual(row.password_hash,'Test-owner-password-2026');assert.ok(row.password_salt);assert.equal(row.role,'owner');
  const member=await user(f,token,'reader1');assert.equal((await f.call('scribe-accounts',{action:'list'},member.token)).status,403);
  assert.equal((await f.call('scribe-accounts',{action:'create',username:'public-register'})).status,401);
  assert.equal((await f.call('scribe-accounts',{action:'login',username:'admin',password:'wrong'})).status,401);
  assert.equal((await f.call('scribe-accounts',{action:'me'},token)).data.user.username,'admin');
});

test('account reset, disable and re-enable invalidate all old app and QR capabilities',async t=>{
  const f=fixture(t),root=await owner(f),member=await user(f,root,'reader2');
  const upload=await f.call('scribe-mobile-upload',{action:'create'},member.token);assert.equal(upload.status,200);
  assert.equal((await f.call('scribe-accounts',{action:'disable',id:member.user.id},root)).status,200);
  assert.equal((await f.call('scribe-accounts',{action:'me'},member.token)).status,401);
  assert.equal((await f.call('scribe-mobile-upload',{action:'status',token:upload.data.token})).status,410);
  await f.call('scribe-accounts',{action:'enable',id:member.user.id},root);
  assert.equal((await f.call('scribe-accounts',{action:'me'},member.token)).status,401);
  assert.equal((await f.call('scribe-mobile-upload',{action:'status',token:upload.data.token})).status,410);
  const reset=await f.call('scribe-accounts',{action:'resetPassword',id:member.user.id},root);assert.ok(reset.data.credentials.password);
  assert.equal((await f.call('scribe-accounts',{action:'login',username:'reader2',password:'Test-member-password-2026'})).status,401);
  assert.equal((await f.call('scribe-accounts',{action:'login',username:'reader2',password:reset.data.credentials.password})).status,200);
});

test('D1 CAS and R2 entry storage preserve independent books, conflicts, counters and cross-account isolation',async t=>{
  const f=fixture(t),root=await owner(f),member=await user(f,root,'reader3');
  const change={kind:'doc',id:'book-a',revision:0,deleted:false,value:{id:'book-a',title:'Original',sourcePages:[{text:'Real content'}]}};
  let sync=await f.call('scribe-library',{action:'sync',changes:[change],activity:{deviceId:crypto.randomUUID(),initialMinutes:30,initialReviewed:12,minutes:5,reviewed:2}},root);assert.equal(sync.status,200);assert.equal(sync.data.entries[0].value.title,'Original');assert.equal(sync.data.counters.minutes,35);
  sync=await f.call('scribe-library',{action:'sync',changes:[{...change,value:{...change.value,title:'stale'}}]},root);assert.equal(sync.data.conflicts.length,1);assert.equal(sync.data.entries[0].value.title,'Original');
  sync=await f.call('scribe-library',{action:'sync',changes:[{...change,revision:1,value:{...change.value,title:'Updated'}}]},root);assert.equal(sync.data.conflicts.length,0);assert.equal(sync.data.entries[0].revision,2);
  const other=await f.call('scribe-library',{action:'sync',changes:[]},member.token);assert.equal(other.data.entries.length,0);assert.equal(other.data.documents.length,0);
  assert.ok(!Object.hasOwn(f.env.DB.raw.prepare('SELECT * FROM library_entries').get(),'value')); // Body lives in R2, not a giant SQLite row.
});

test('confirmed manifests lock order; reversed transfer completion never changes reading order; originals are checked before finalization',async t=>{
  const f=fixture(t),root=await owner(f),created=await f.call('scribe-mobile-upload',{action:'create',title:'Test（2 页）'},root),token=created.data.token;
  const files=[{name:'first.txt',size:5,mime:'text/plain',clientId:crypto.randomUUID()},{name:'second.txt',size:6,mime:'text/plain',clientId:crypto.randomUUID()}];
  assert.equal((await f.call('scribe-mobile-upload',{action:'prepare',token,manifest:{files,originals:[]}})).status,200);
  assert.equal((await f.call('scribe-mobile-upload',{action:'prepare',token,manifest:{files:[...files].reverse(),originals:[]}})).status,409);
  assert.equal((await f.call('scribe-mobile-upload',{action:'complete',token})).status,409);
  for(const order of [1,0]){
    const signed=(await f.call('scribe-mobile-upload',{action:'sign',token,order,...files[order]})).data;
    assert.equal(signed.protocol,'scribe-r2-multipart-v1');
    let r=await post(f.worker,f.env,signed.uploadUrl+'&action=start','POST');assert.equal(r.status,200);
    const data=order?'second':'first';r=await post(f.worker,f.env,signed.uploadUrl+'&part=1','PUT',data,{'x-content-sha256':await hash(data)});assert.equal(r.status,200);
    assert.equal((await post(f.worker,f.env,signed.uploadUrl+'&part=1','PUT',data)).status,200); // Lost response, same bytes.
    assert.equal((await post(f.worker,f.env,signed.uploadUrl+'&part=1','PUT','xxxxx')).status,order?409:409);
    assert.equal((await post(f.worker,f.env,signed.uploadUrl+'&action=complete','POST')).status,200);
    assert.equal((await f.call('scribe-mobile-upload',{action:'register',token,fileId:signed.fileId})).status,200);
  }
  assert.equal((await f.call('scribe-mobile-upload',{action:'complete',token})).status,200);
  await Promise.allSettled(f.tasks);
  const listing=await f.call('scribe-mobile-upload',{action:'status',token});assert.deepEqual(listing.data.files.map(f=>f.name),['first.txt','second.txt']);
  const pages=await f.call('document-pages',{sessionId:created.data.sessionId,cursor:0},root);assert.equal(pages.data.sourcePages.length,2);assert.equal(pages.data.sourcePages[0].name,'first.txt');
  assert.equal((await post(f.worker,f.env,pages.data.sourcePages[0].url,'GET')).status,200);
  const forged=pages.data.sourcePages[0].url.replace('c=','c=x');assert.equal((await post(f.worker,f.env,forged,'GET')).status,403);
});

test('source PDF completeness, content size checks, CSRF and incomplete AI output fail without dropping data',async t=>{
  const f=fixture(t),root=await owner(f),created=await f.call('scribe-mobile-upload',{action:'create'},root),token=created.data.token;
  const files=[{name:'page.jpg',size:20,mime:'image/jpeg',clientId:crypto.randomUUID()}];
  const originals=[{name:'source.pdf',size:20,mime:'application/pdf',sourceId:crypto.randomUUID(),originalName:'book.pdf',originalSize:40,part:0,parts:2}];
  assert.equal((await f.call('scribe-mobile-upload',{action:'prepare',token,manifest:{files,originals}})).status,400);
  assert.equal((await f.req('/api/scribe-accounts',{action:'login',username:'admin',password:'Test-owner-password-2026'},{Origin:'https://evil.test'})).status,403);
  assert.throws(()=>parseResponse({status:'incomplete',output_text:'partial'}),/完整/);
  assert.throws(()=>parseResponse({status:'failed',error:{message:'no'}}),/完整/);
  const library=f.env.DB.raw.prepare('SELECT library_id FROM accounts WHERE username=?').get('admin').library_id;
  let sent;
  const answer=await requestAI({...f.env,OPENAI_API_KEY:'fake-for-test'},library,'test prompt',[],{fetcher:async(url,request)=>{sent={url,...request};return Response.json({status:'completed',output_text:'answer',usage:{input_tokens:2,output_tokens:1,input_tokens_details:{cached_tokens:1}}});}});
  assert.equal(answer,'answer');assert.equal(sent.url,'https://api.openai.com/v1/responses');const body=JSON.parse(sent.body);assert.equal(body.model,'gpt-6-luna');assert.equal(body.store,false);assert.ok(!JSON.stringify(sent.headers).includes('Enter'));assert.equal(f.env.DB.raw.prepare('SELECT cached_tokens FROM ai_usage').get().cached_tokens,1);
});

test('portable backups preserve book/card ids and texts without reconnecting obsolete Enter sessions',()=>{
  const payload={docs:[{id:'cloud-old',cloudSessionId:'old',sourcePages:[{id:'p',text:'All paragraphs',paragraphs:[{text:'source',translation:'译文'}],url:'https://old.invalid/signed'}]}],cards:[{id:'c',bookId:'cloud-old',review:{dueAt:123}}]};const converted=portableBackup(payload);
  assert.equal(converted.docs[0].id,'cloud-old');assert.equal(converted.docs[0].cloudSessionId,undefined);assert.equal(converted.docs[0].sourcePages[0].text,'All paragraphs');assert.equal(converted.docs[0].sourcePages[0].url,undefined);assert.deepEqual(converted.cards,payload.cards);assert.equal(payload.docs[0].cloudSessionId,'old');
});

test('Sites keyset sync traverses more than 1000 records and preserves the last card',async t=>{
  const f=fixture(t),root=await owner(f),library=f.env.DB.raw.prepare('SELECT library_id FROM accounts WHERE username=?').get('admin').library_id;
  const record=f.env.DB.raw.prepare("INSERT INTO library_entries(library_id,kind,entry_id,value_path,revision,deleted,updated_at) VALUES(?,'card',?,?,1,0,?)");
  for(let n=0;n<1005;n++){const name='c'+String(n).padStart(4,'0'),path='entry-test/'+name;await f.env.BUCKET.put(path,JSON.stringify({id:name,term:'word-'+n,documentId:n%2?'book-a':'book-b'}));record.run(library,name,path,new Date().toISOString());}
  let response=await f.call('scribe-library',{action:'sync',changes:[]},root);assert.equal(response.status,200);const entries=[...response.data.entries];let cursor=response.data.entryCursor;
  while(cursor!==null){response=await f.call('library-entries',{cursor},root);assert.equal(response.status,200);entries.push(...response.data.entries);cursor=response.data.nextCursor;}
  assert.equal(entries.length,1005);assert.equal(new Set(entries.map(e=>e.entry_id)).size,1005);assert.equal(entries.at(-1).value.term,'word-1004');assert.equal(entries.at(-1).value.documentId,'book-b');
});

test('uploaded text cannot be served as active HTML; signed reads revoke on trash and recover on restore',async t=>{
  const f=fixture(t),root=await owner(f),created=await f.call('scribe-mobile-upload',{action:'create'},root),token=created.data.token;
  const file={name:'notes.txt',size:13,mime:'text/html',clientId:crypto.randomUUID()};
  await f.call('scribe-mobile-upload',{action:'prepare',token,manifest:{files:[file],originals:[]}});
  const signed=(await f.call('scribe-mobile-upload',{action:'sign',token,order:0,...file})).data;
  await post(f.worker,f.env,signed.uploadUrl+'&action=start','POST');await post(f.worker,f.env,signed.uploadUrl+'&part=1','PUT','<b>unsafe</b>');await post(f.worker,f.env,signed.uploadUrl+'&action=complete','POST');await f.call('scribe-mobile-upload',{action:'register',token,fileId:signed.fileId});
  assert.equal((await f.call('scribe-mobile-upload',{action:'complete',token})).status,200);
  const pages=await f.call('scribe-mobile-upload',{action:'pages',sessionId:created.data.sessionId},root),url=pages.data.files[0].url;
  let response=await post(f.worker,f.env,url,'GET');assert.equal(response.status,200);assert.match(response.headers.get('content-type'),/^text\/plain/);assert.equal(response.headers.get('x-content-type-options'),'nosniff');
  await f.call('scribe-library',{action:'trash',sessionId:created.data.sessionId},root);response=await post(f.worker,f.env,url,'GET');assert.equal(response.status,404);assert.ok(await f.env.BUCKET.head(f.env.DB.raw.prepare('SELECT storage_path FROM upload_files').get().storage_path));
  const entry=f.env.DB.raw.prepare('SELECT * FROM library_entries').get();
  const stale=await f.call('scribe-library',{action:'sync',changes:[{kind:'doc',id:'cloud-'+created.data.sessionId,revision:entry.revision,value:{id:'cloud-'+created.data.sessionId,title:'Recent reading progress'},deleted:false}]},root);
  assert.ok(stale.data.entries[0].value.deletedAt,'a stale tab cannot undo trash by syncing progress');
  assert.equal(stale.data.documents.length,0);
  assert.equal((await post(f.worker,f.env,url,'GET')).status,404);
  const restored=await f.call('scribe-library',{action:'restore',sessionId:created.data.sessionId},root);
  assert.equal(restored.status,200);
  assert.equal(restored.data.entry.value.deletedAt,undefined);
  response=await post(f.worker,f.env,url,'GET');assert.equal(response.status,200);
});

test('owner configures OCR concurrency and provider without exposing credentials', async t => {
  const f = fixture(t), root = await owner(f), member = await user(f,root,'reader4');
  f.env.OPENAI_API_KEY = 'fake-cloud-key-for-test';
  const name = 'scribe-ai-settings';
  assert.equal((await f.call(name,{action:'get'},member.token)).status,403);
  const defaults = (await f.call(name,{action:'get'},root)).data;
  assert.equal(defaults.parallelism,4);
  assert.equal(defaults.ocrModel,'gpt-6-luna');
  assert.equal(defaults.configured,true);
  const key = 'fake-custom-key-for-test';
  const options = {action:'save',provider:'openai',parallelism:6,ocrModel:'image-model',reviewModel:'review-model',textModel:'text-model',apiKey:key};
  assert.equal((await f.call(name,{...options,parallelism:9},root)).status,400);
  assert.equal((await f.call(name,{...options,provider:'compatible'},root)).status,400);
  const account=f.env.DB.raw.prepare("SELECT * FROM accounts WHERE role='owner'").get();
  const response = {status:200,data:await aiSettingsAction(f.env,account,options,{fetcher:successfulProbe})};
  assert.equal(response.status,200);
  assert.equal(response.data.parallelism,6);
  assert.ok(!JSON.stringify(response.data).includes(key));
  assert.ok(!JSON.stringify(response.data).includes('sealed'));
  const stored = f.env.DB.raw.prepare('SELECT settings FROM scribe_ai_settings').get().settings;
  assert.ok(!stored.includes(key));
  const library = f.env.DB.raw.prepare("SELECT library_id FROM accounts WHERE role='owner'").get().library_id;
  assert.equal((await aiSettingsAction(f.env,account,{...options,apiKey:''},{fetcher:successfulProbe})).activated,true);
  await requestAI(f.env,library,'fixture',[],{fetcher:async (url,request) => {
    assert.equal(url,'https://api.openai.com/v1/responses');
    assert.equal(request.headers.Authorization,'Bearer '+key);
    assert.equal(JSON.parse(request.body).model,'text-model');
    return Response.json({status:'completed',output_text:'answer'});
  }});
  const restored={data:await aiSettingsAction(f.env,account,{action:'save',provider:'cloud',parallelism:4},{fetcher:successfulProbe})};
  assert.equal(restored.data.activated,true);
  for(const field of ['provider','parallelism','ocrModel','textModel','endpoint'])assert.deepEqual(restored.data[field],defaults[field]);
  assert.ok(!f.env.DB.raw.prepare('SELECT settings FROM scribe_ai_settings').get().settings.includes('sealed'));
});

test('adaptive queue starts up to eight pages in parallel and honors provider cooldown',async t=>{
  const f=fixture(t),root=await owner(f);
  f.env.OPENAI_API_KEY='fixture';
  f.env.DB.raw.prepare('INSERT INTO scribe_ai_settings(id,settings) VALUES(1,?)')
    .run(JSON.stringify({provider:'cloud',automatic:true,parallelism:4}));
  const {sessionId}= (await f.call('scribe-mobile-upload',{action:'create'},root)).data;
  const library=f.env.DB.raw.prepare('SELECT library_id FROM accounts').get().library_id;
  const stamp=new Date().toISOString();
  f.env.DB.raw.prepare("UPDATE upload_sessions SET completed_at=?,file_count=30,ocr_status='processing' WHERE id=?").run(stamp,sessionId);
  const insert=f.env.DB.raw.prepare(`INSERT INTO upload_files(id,session_id,role,queue_order,name,size,mime,storage_path,uploaded_at,created_at)
    VALUES(?,?,'page',?,'page.jpg',1,'image/jpeg',?,?,?)`);
  for(let i=0;i<30;i++){
    const object='adaptive-original-'+i;
    insert.run('adaptive-'+i,sessionId,i,object,stamp,stamp);
    await f.env.BUCKET.put(object,new Uint8Array([1]));
  }
  const status=async()=>(await f.call('scribe-mobile-upload',{action:'statusById',sessionId,summary:true},root)).data;
  assert.equal((await status()).parallelism,8);
  let open,release,started=0;
  const ready=new Promise(resolve=>{open=resolve;}),held=new Promise(resolve=>{release=resolve;});
  const fetcher=async()=>{if(++started===8)open();await held;return Response.json({status:'completed',output_text:'A properly stored original.'});};
  const wave=Array.from({length:8},()=>workOne(f.env,library,sessionId,{fetcher}));
  try{
    await Promise.race([ready,new Promise((_,reject)=>setTimeout(()=>reject(new Error('queue slots did not fill')),2000).unref())]);
    assert.equal((await workOne(f.env,library,sessionId,{fetcher})).worked,false);
  }finally{release();await Promise.all(wave);}
  assert.equal(started,8);
  f.env.DB.raw.prepare('INSERT INTO scribe_ai_queue_control(id,resume_at) VALUES(1,?)').run(Date.now()+60000);
  assert.equal((await status()).parallelism,1);
  const delayed=await workOne(f.env,library,sessionId,{fetcher});
  assert.equal(delayed.worked,false);assert.ok(delayed.retryAfterMs>0);assert.equal(started,8);
});

test('30 image pages run concurrently, preserve upload order and require valid original-image review', async t => {
  const f = fixture(t), root = await owner(f);
  f.env.OPENAI_API_KEY = 'fake-queue-key-for-test';
  const created = await f.call('scribe-mobile-upload',{action:'create',title:'Parallel pages'},root);
  const sessionId = created.data.sessionId;
  const library = f.env.DB.raw.prepare("SELECT library_id FROM upload_sessions WHERE id=?").get(sessionId).library_id;
  const time = new Date().toISOString();
  f.env.DB.raw.prepare("UPDATE upload_sessions SET completed_at=?,file_count=30,ocr_status='processing' WHERE id=?").run(time,sessionId);
  const insert = f.env.DB.raw.prepare("INSERT INTO upload_files(id,session_id,role,queue_order,name,size,mime,storage_path,uploaded_at,created_at) VALUES(?,?,'page',?,?,1,'image/jpeg',?,?,?)");
  for(let index=0;index<30;index++){
    const storage = 'fixture/page-'+index;
    await f.env.BUCKET.put(storage,new Uint8Array([index]));
    insert.run(crypto.randomUUID(),sessionId,index,'page-'+index+'.jpg',storage,time,time);
  }
  let held = [], ready;
  const firstWave = new Promise(resolve => {ready=resolve;});
  const responses = text => Response.json({status:'completed',output_text:text});
  const draft = index => JSON.stringify({pageRole:'unknown',chapter:null,headings:[],boxes:[],draft:'Chapter '+index+'\n\nThis page contains a paragraph.'});
  const fetcher = async (_url,request) => {
    const {model,input} = JSON.parse(request.body);
    const [prompt,image] = input[0].content;
    if(!image){
      assert.equal(model,'gpt-5.5');
      return responses(JSON.stringify(['章节','这是正文。']));
    }
    const index = atob(image.image_url.split(',')[1]).charCodeAt(0);
    if(prompt.text.includes('结构勘验员')&&!prompt.text.includes('排版编辑')){
      assert.match(prompt.text,/包含 pageRole、chapter、headings、boxes、draft/);
    }
    if(prompt.text.includes('排版编辑')){
      if(index===29) return responses('[{"kind":"unknown","text":"bad layout"}]');
      return responses(JSON.stringify([{kind:'title',text:'Chapter '+index},{kind:'paragraph',text:'This page contains a paragraph.'}]));
    }
    if(held.length<4) return new Promise(resolve => {
      held.push(() => resolve(responses(draft(index))));
      if(held.length===4)ready();
    });
    return responses(draft(index));
  };
  const advance = () => workOne(f.env,library,sessionId,{fetcher});
  const initial = Array.from({length:4},advance);
  await Promise.race([firstWave,new Promise((_,reject)=>setTimeout(()=>reject(new Error('Four pages did not start')),2000).unref())]);
  assert.equal((await advance()).worked,false);
  for(const release of held.slice().reverse())release();
  await Promise.all(initial);
  for(let wave=0;wave<40;wave++){
    if((await Promise.all(Array.from({length:4},advance))).every(result=>!result.worked))break;
  }
  const first = (await f.call('document-pages',{sessionId,cursor:0},root)).data;
  const rest = (await f.call('document-pages',{sessionId,cursor:first.nextCursor},root)).data;
  const pages = [...first.sourcePages,...rest.sourcePages];
  assert.deepEqual(pages.map(page=>page.name),Array.from({length:30},(_,index)=>'page-'+index+'.jpg'));
  assert.ok(pages.slice(0,29).every(page=>page.ocrStatus==='complete'));
  assert.deepEqual(pages[0].paragraphs.map(value=>[value.kind,value.translation]),[['title','章节'],['paragraph','这是正文。']]);
  assert.equal(pages[29].ocrStage,'review');
  assert.equal(pages[29].ocrStatus,'retry');
  assert.match(pages[29].error,/差异过大/);
  assert.equal(pages[29].paragraphs[0].text,'Chapter 29');
  const reset = await f.call('scribe-queue',{action:'reformat',fileId:pages[0].sourceFileId},root);
  assert.equal(reset.status,200);
  const again = await f.call('scribe-queue',{action:'reformat',fileId:pages[0].sourceFileId},root);
  assert.equal(again.status,409);
  const reviewed = (await f.call('document-pages',{sessionId,cursor:0},root)).data.sourcePages[0];
  assert.equal(reviewed.ocrStage,'layout');
  assert.equal(reviewed.paragraphs[0].translation,'章节');
});

test('image recovery saves an interactive English draft without overwriting or transferring ownership', async t => {
  const f=fixture(t),root=await owner(f),member=await user(f,root,'reader5');
  const {data:session}=await f.call('scribe-mobile-upload',{action:'create',title:'Recovery fixture'},root);
  const now=new Date().toISOString(),fileId=crypto.randomUUID();
  f.env.DB.raw.prepare("UPDATE upload_sessions SET completed_at=?,file_count=1,ocr_status='partial' WHERE id=?").run(now,session.sessionId);
  f.env.DB.raw.prepare("INSERT INTO upload_files(id,session_id,role,queue_order,name,size,mime,storage_path,uploaded_at,created_at,ocr_status) VALUES(?,?,'page',0,'scan.jpg',1,'image/jpeg','scan',?,?,'error')").run(fileId,session.sessionId,now,now);
  await f.env.BUCKET.put('scan',new Uint8Array([12]));
  const line={text:'Another paragraph.',ocr:{scale:1.05,box:[100,140,540,164],lineHeight:24}};
  const recover={action:'saveLocalDraft',fileId,paragraphs:['Reading from the original scan.',line]};
  assert.equal((await f.call('scribe-queue',recover,member.token)).status,404);
  assert.equal((await f.call('scribe-queue',{...recover,paragraphs:['\u0000']},root)).status,422);
  assert.deepEqual((await f.call('scribe-queue',recover,root)).data,{saved:true});
  assert.deepEqual((await f.call('scribe-queue',{...recover,paragraphs:['Overwrite this page.']},root)).data,{saved:false});
  const {sourcePages}= (await f.call('document-pages',{sessionId:session.sessionId,cursor:0},root)).data;
  assert.equal(sourcePages[0].ocrStage,'review');
  assert.equal(sourcePages[0].ocrStatus,'pending','a restored draft continues into the review/translation queue');
  assert.equal(sourcePages[0].textSource,'local-ocr');
  assert.deepEqual(sourcePages[0].paragraphs.map(p=>p.text),['Reading from the original scan.',line.text]);
  assert.deepEqual(sourcePages[0].paragraphs[1].ocr,line.ocr);
  assert.equal((await post(f.worker,f.env,sourcePages[0].url,'GET')).status,200);
  assert.deepEqual((await f.call('scribe-queue',{action:'retryBook',sessionId:session.sessionId},root)).data,{queued:0});
  assert.ok(f.env.DB.raw.prepare('SELECT result_path FROM upload_files WHERE id=?').get(fileId).result_path);
});

test('AI diagnostics separate upstream quota, permissions and transport failures',async t=>{
  const f=fixture(t);await owner(f);
  f.env.OPENAI_API_KEY='test-only';
  const account=f.env.DB.raw.prepare("SELECT * FROM accounts WHERE role='owner'").get();
  const results=await checkAIConnection(f.env,account,{fetcher:async (_,request)=>{
    const {model}=JSON.parse(request.body);
    if(model==='gpt-6-luna')return Response.json({error:{code:'insufficient_quota'}},{status:429});
    throw new DOMException('secret upstream details','TimeoutError');
  }});
  assert.match(results.checks[0].error,/额度不足/);
  assert.match(results.checks[1].error,/超时/);
  assert.ok(!JSON.stringify(results).includes('secret upstream details'));
  assert.equal(f.env.DB.raw.prepare('SELECT COUNT(*) AS n FROM scribe_ai_queue_control').get().n,0);
  await assert.rejects(()=>requestAI(f.env,account.library_id,'test',[],{probe:true,fetcher:async()=>Response.json({error:{code:'invalid_api_key'}},{status:401})}),error=>error.status===424&&error.aiReason==='key');
});


test('word cards return phonetics and Chinese without an AI key, including screenshot words and inflections',async t=>{
  const f=fixture(t),root=await owner(f);
  const words=['Johnson','afraid','obvious','went','children','socioeconomic','mammals','puppies','dogs'];
  const response=await f.call('scribe-study',{action:'define',words:words.map(word=>({word,sentence:'A sentence using '+word+'.'}))},root);
  assert.equal(response.status,200);
  assert.deepEqual(response.data.words.map(entry=>entry.word),words);
  assert.match(response.data.words[0].meaning,/约翰逊/);
  assert.equal(response.data.words[1].phonetic,'/əˈfreɪd/');
  assert.match(response.data.words[1].meaning,/害怕/);
  assert.match(response.data.words[2].meaning,/明显/);
  assert.equal(response.data.words[6].phonetic,'/ˈmæməlz/');
  assert.match(response.data.words[6].meaning,/哺乳动物/);
  assert.equal(response.data.words[7].phonetic,'/ˈpʌpiz/');
  assert.match(response.data.words[7].meaning,/小狗/);
  assert.ok(response.data.words.every(entry=>entry.phonetic.startsWith('/')&&entry.source==='dictionary'));
  assert.equal(f.env.DB.raw.prepare('SELECT COUNT(*) AS n FROM ai_usage').get().n,0);
  assert.equal(await dictionaryEntry('__proto__'),null);
  const mixed=await f.call('scribe-study',{action:'define',words:[{word:'afraid'},{word:'thisisnotawordzzzz'}]},root);
  assert.equal(mixed.status,200);
  assert.match(mixed.data.words[0].meaning,/害怕/);
  assert.equal(mixed.data.words[1].found,false);
  assert.equal((await f.call('scribe-study',{action:'define',words:[{word:'afraid'}]})).status,401);
});

test('AI requests use Workers-compatible redirect mode and never forward credentials through redirects',async t=>{
  const f=fixture(t),root=await owner(f);f.env.OPENAI_API_KEY='test-only';
  const account=f.env.DB.raw.prepare("SELECT * FROM accounts WHERE role='owner'").get();
  const requests=[];
  const fetcher=async(url,options)=>{
    if(options.redirect==='error')throw new TypeError('Invalid redirect value');
    requests.push({url,mode:options.redirect});
    return Response.json({status:'completed',output_text:'OK'});
  };
  assert.equal(await requestAI(f.env,account.library_id,'OK',[],{fetcher}),'OK');
  assert.equal(requests[0].mode,'manual');
  await assert.rejects(()=>requestAI(f.env,account.library_id,'OK',[],{fetcher:async()=>new Response(null,{status:307,headers:{Location:'https://untrusted.invalid/'}})}),/重定向/);
  assert.equal(requests.length,1);
});

test('empty or English-only translations never become completed, while old checked blanks are retried',async t=>{
  const f=fixture(t);await owner(f);f.env.OPENAI_API_KEY='test-only';
  const account=f.env.DB.raw.prepare("SELECT * FROM accounts WHERE role='owner'").get();
  const original={text:'Dogs are mammals.\n\nPuppies are young dogs.',paragraphs:[
    {text:'Dogs are mammals.',translation:'',translationChecked:true},
    {text:'Puppies are young dogs.',translation:'幼犬是年幼的狗。'},
    {text:']',translation:''}
  ]};
  for(const answer of ['[""]','["Dogs are mammals."]']){
    await assert.rejects(()=>translateResult(f.env,account.library_id,original,'fixture',{fetcher:async()=>Response.json({status:'completed',output_text:answer})}),/完整中文译文/);
    assert.equal(original.paragraphs[0].translation,'');
    assert.equal(original.paragraphs[1].translation,'幼犬是年幼的狗。');
  }
  const result=await translateResult(f.env,account.library_id,original,'fixture',{fetcher:async()=>Response.json({status:'completed',output_text:'["狗是哺乳动物。"]'})});
  assert.deepEqual(result.paragraphs.map(p=>p.translation),['狗是哺乳动物。','幼犬是年幼的狗。']);
});

test('a recovered draft can receive persistent bilingual paragraphs before image review and remains reviewable',async t=>{
  const f=fixture(t),root=await owner(f);f.env.OPENAI_API_KEY='test-only';
  const account=f.env.DB.raw.prepare("SELECT * FROM accounts WHERE role='owner'").get();
  const {sessionId}=(await f.call('scribe-mobile-upload',{action:'create'},root)).data;
  const fileId=crypto.randomUUID(),stamp=new Date().toISOString(),resultPath='test/recovered.json';
  f.env.DB.raw.prepare("UPDATE upload_sessions SET completed_at=?,file_count=1,ocr_status='partial' WHERE id=?").run(stamp,sessionId);
  f.env.DB.raw.prepare("INSERT INTO upload_files(id,session_id,role,queue_order,name,size,mime,storage_path,uploaded_at,created_at,ocr_status,ocr_stage,result_path) VALUES(?,?,'page',0,'page.jpg',1,'image/jpeg','test/original',?,?,'error','review',?)").run(fileId,sessionId,stamp,stamp,resultPath);
  await f.env.BUCKET.put(resultPath,JSON.stringify({source:'local-ocr',text:'Dogs are mammals.',paragraphs:[{text:'Dogs are mammals.',translation:'',translationChecked:true}]}));
  const result=await studyAction(f.env,account,{action:'translate',fileId},{fetcher:async()=>Response.json({status:'completed',output_text:'["狗是哺乳动物。"]'})});
  assert.equal(result.paragraphs[0].translation,'狗是哺乳动物。');
  const file=f.env.DB.raw.prepare('SELECT * FROM upload_files WHERE id=?').get(fileId);
  assert.equal(file.ocr_stage,'review');assert.equal(file.ocr_status,'error');
  assert.equal((await f.env.BUCKET.get(file.result_path)).size>0,true);
  const persisted=(await f.call('document-pages',{sessionId,cursor:0},root)).data.sourcePages[0];
  assert.equal(persisted.paragraphs[0].translation,'狗是哺乳动物。');
});

test('whole-book layout upgrade is ownership scoped, idempotent and preserves current readable versions and active leases',async t=>{
  const f=fixture(t),root=await owner(f),member=await user(f,root,'layout-reader');
  const {data:session}=await f.call('scribe-mobile-upload',{action:'create',title:'Layout migration'},root);
  const stamp=new Date().toISOString(),sessionId=session.sessionId;
  f.env.DB.raw.prepare("UPDATE upload_sessions SET completed_at=?,file_count=4,ocr_status='complete' WHERE id=?").run(stamp,sessionId);
  for(let n=0;n<4;n++){
    await f.env.BUCKET.put('result-'+n,JSON.stringify({layoutVersion:n===1?4:0,paragraphs:[{text:'Preserved text.',translation:'保留译文。'}]}));
    f.env.DB.raw.prepare("INSERT INTO upload_files(id,session_id,role,queue_order,name,size,mime,storage_path,result_path,uploaded_at,created_at,ocr_status,ocr_stage,lease_id) VALUES(?,?,'page',?,'page.jpg',1,'image/jpeg',?,?,?,?,?,'complete',?)")
      .run('layout-'+n,sessionId,n,'original-'+n,'result-'+n,stamp,stamp,n===2?'processing':n===3?'error':'complete',n===2?'active-lease':null);
  }
  assert.equal((await f.call('scribe-queue',{action:'reformatBook',sessionId},member.token)).status,404);
  assert.deepEqual((await f.call('scribe-queue',{action:'reformatBook',sessionId},root)).data,{queued:2,nextCursor:null});
  assert.deepEqual((await f.call('scribe-queue',{action:'reformatBook',sessionId},root)).data,{queued:0,nextCursor:null});
  const rows=f.env.DB.raw.prepare('SELECT result_path,ocr_stage,ocr_status,lease_id FROM upload_files WHERE session_id=? ORDER BY queue_order').all(sessionId);
  assert.equal(rows[0].result_path,'result-0');assert.equal(rows[0].ocr_stage,'layout');
  assert.equal(rows[1].ocr_status,'complete');assert.equal(rows[2].lease_id,'active-lease');
  assert.equal(JSON.parse(await (await f.env.BUCKET.get('result-0')).text()).paragraphs[0].translation,'保留译文。');
});

test('image inventory restores a missing photo title on its own page and forces both source boxes before completion',async t=>{
  const f=fixture(t),root=await owner(f);f.env.OPENAI_API_KEY='fake-plan-test-key';
  const {data:session}=await f.call('scribe-mobile-upload',{action:'create',title:'Chapter opening'},root);
  const stamp=new Date().toISOString(),fileId='opening-plan-fixture',sessionId=session.sessionId;
  f.env.DB.raw.prepare("UPDATE upload_sessions SET completed_at=?,file_count=1,ocr_status='processing' WHERE id=?").run(stamp,sessionId);
  f.env.DB.raw.prepare("INSERT INTO upload_files(id,session_id,role,queue_order,name,size,mime,storage_path,result_path,uploaded_at,created_at,ocr_status,ocr_stage) VALUES(?,?,'page',0,'page.jpg',1,'image/jpeg','plan-image','plan-draft',?,?,'pending','review')").run(fileId,sessionId,stamp,stamp);
  const paragraphs=[{text:'Arguments play a significant role in our lives.',translation:'论证在生活中很重要。'},
    {text:'• Analysis and evaluation of arguments.'},{text:'() Definition of arguments'},
    {text:'When you make a claim and support it with reasons, you are making an argument.'},
    {text:'An argument is not an unsupported claim or an assertion of opinion.'}];
  await f.env.BUCKET.put('plan-image',new Uint8Array([1]));
  await f.env.BUCKET.put('plan-draft',JSON.stringify({text:paragraphs.map(b=>b.text).join('\n\n'),paragraphs}));
  const library=f.env.DB.raw.prepare('SELECT library_id FROM upload_sessions WHERE id=?').get(sessionId).library_id;
  const plan={pageRole:'opening',chapter:{label:'CHAPTER 2',title:'BASICS OF ARGUMENTS'},headings:[{text:'1 Definition of arguments',level:1}],boxes:[
    {id:'intro',role:'objectives',start:'Arguments play a significant role',end:'Analysis and evaluation of arguments'},
    {id:'definition',role:'definition',start:'When you make a claim',end:'or an assertion of opinion'}]};
  let calls=0;
  const fetcher=async(_url,request)=>{
    calls++;const prompt=JSON.parse(request.body).input[0].content[0].text;
    if(prompt.includes('结构勘验员'))return Response.json({status:'completed',output_text:JSON.stringify(plan)});
    assert.match(prompt,/必须落实的本页结构清单/);
    // A visually flat review is repaired from the same-image inventory.
    return Response.json({status:'completed',output_text:JSON.stringify(paragraphs.map(b=>({...b,kind:'paragraph'})))});
  };
  await workOne(f.env,library,sessionId,{fetcher});
  let file=f.env.DB.raw.prepare('SELECT * FROM upload_files WHERE id=?').get(fileId);
  assert.equal(file.ocr_stage,'review');assert.equal(calls,1);
  let saved=JSON.parse(await(await f.env.BUCKET.get(file.result_path)).text());
  assert.equal(saved.layoutPlan.version,4);assert.equal(saved.paragraphs[0].translation,paragraphs[0].translation);
  await workOne(f.env,library,sessionId,{fetcher});
  file=f.env.DB.raw.prepare('SELECT * FROM upload_files WHERE id=?').get(fileId);
  assert.equal(file.ocr_stage,'translate');assert.equal(calls,2);
  saved=JSON.parse(await(await f.env.BUCKET.get(file.result_path)).text());
  assert.deepEqual(saved.paragraphs.slice(0,2).map(b=>b.text),['CHAPTER 2','BASICS OF ARGUMENTS']);
  assert.equal(saved.layoutVersion,4);
  assert.equal(saved.paragraphs.find(b=>b.text==='1 Definition of arguments').kind,'heading');
  assert.deepEqual([...new Set(saved.paragraphs.map(b=>b.groupId).filter(Boolean))],['intro','definition']);
  assert.equal(saved.paragraphs[2].translation,'论证在生活中很重要。');
  assert.ok(await f.env.BUCKET.get('plan-draft'),'previous readable result remains available');
});

test('broken bilingual layout retries from the saved page with compact English and then verified translation',async t=>{
  const f=fixture(t),token=await owner(f);
  const account=f.env.DB.raw.prepare("SELECT * FROM accounts WHERE role='owner'").get();
  await aiSettingsAction(f.env,account,{action:'save',provider:'compatible',protocol:'chat',
    endpoint:'https://maas.qianwenaiapi.com/compatible-mode/v1',parallelism:2,ocrModel:'qwen3-vl-plus',
    textModel:'qwen3-vl-plus',apiKey:'test-qianwen-key'},{fetcher:successfulProbe});
  const {sessionId}=(await f.call('scribe-mobile-upload',{action:'create'},token)).data;
  const stamp=new Date().toISOString();
  f.env.DB.raw.prepare("UPDATE upload_sessions SET completed_at=?,file_count=2,ocr_status='partial' WHERE id=?").run(stamp,sessionId);
  const insert=f.env.DB.raw.prepare(`INSERT INTO upload_files(id,session_id,role,queue_order,name,mime,size,storage_path,result_path,uploaded_at,created_at,ocr_status,ocr_stage,ocr_error)
    VALUES(?,?,'page',?,'scan.jpg','image/jpeg',1,?,?,?, ?,?,'review',?)`);
  const heading='3.3 Research methods',body='Mixed methods combine complementary forms of evidence.';
  const layoutPlan={pageRole:'continuation',chapter:null,headings:[{text:heading,level:2}],boxes:[],version:3};
  const draft={text:heading+'\n\n'+body,paragraphs:[{text:heading},{text:body}],layoutPlan};
  for(const [index,id] of ['legacy-format','new-format'].entries()){
    const old=index===0;
    insert.run(id,sessionId,index,'original-'+id,'draft-'+id,stamp,stamp,old?'error':'pending',
      old?'原页审校的排版格式不完整，已保留识别稿。':'');
    await f.env.BUCKET.put('original-'+id,new Uint8Array([1]));
    await f.env.BUCKET.put('draft-'+id,JSON.stringify(draft));
  }
  const status=async()=>(await f.call('scribe-mobile-upload',{action:'statusById',sessionId,summary:true},token)).data;
  assert.equal((await status()).ocrStatus,'processing');
  const get=f.env.DB.raw.prepare('SELECT ocr_stage,result_path FROM upload_files WHERE id=?');
  assert.equal(get.get('legacy-format').ocr_stage,'layout-format');
  const reply=content=>Response.json({choices:[{finish_reason:'stop',message:{content}}]});
  let formatRecoveries=0,translations=0,malformed=0;
  const fetcher=async(_,req)=>{
    const request=JSON.parse(req.body),prompt=request.messages[0].content[0].text;
    if(prompt.includes('本轮只审校英文')){
      assert.deepEqual(request.response_format,{type:'json_object'});
      assert.ok(request.messages[0].content.some(x=>x.type==='image_url'));
      formatRecoveries++;
      return reply(JSON.stringify({...layoutPlan,blocks:[{kind:'heading',text:heading,level:2},{kind:'paragraph',text:body}]}));
    }
    if(request.messages[0].content.some(x=>x.type==='image_url')){
      assert.deepEqual(request.response_format,{type:'json_object'});
      malformed++;
      return reply('{"blocks":[{"kind":"paragraph","text":"Incomplete');
    }
    assert.equal(request.response_format,undefined);
    translations++;
    return reply(JSON.stringify(['研究方法','混合方法结合互补形式的证据。']));
  };
  await workOne(f.env,account.library_id,sessionId,{fetcher});
  assert.equal(get.get('new-format').ocr_stage,'layout-format');
  assert.equal(get.get('new-format').result_path,'draft-new-format');
  assert.equal((await status()).bilingualReady,false);
  for(let i=0;i<4;i++)await workOne(f.env,account.library_id,sessionId,{fetcher});
  const ready=await status();assert.equal(ready.bilingualReady,true);
  assert.deepEqual({formatRecoveries,translations,malformed},{formatRecoveries:2,translations:2,malformed:1});
  for(const id of ['legacy-format','new-format']){
    const final=await(await f.env.BUCKET.get(get.get(id).result_path)).json();
    assert.deepEqual(final.paragraphs.map(x=>[x.kind,x.text,x.translation]),[
      ['heading',heading,'研究方法'],['paragraph',body,'混合方法结合互补形式的证据。']
    ]);
  }
});

test('saved review errors resume once without rerunning completed pages and still require translations',async t=>{
  const f=fixture(t),token=await owner(f);
  f.env.OPENAI_API_KEY='fixture';
  const {sessionId}=(await f.call('scribe-mobile-upload',{action:'create'},token)).data;
  const stamp=new Date().toISOString();
  f.env.DB.raw.prepare("UPDATE upload_sessions SET completed_at=?,file_count=2,ocr_status='partial' WHERE id=?").run(stamp,sessionId);
  const insert=f.env.DB.raw.prepare(`INSERT INTO upload_files(id,session_id,role,queue_order,name,mime,size,storage_path,result_path,uploaded_at,created_at,ocr_status,ocr_stage,ocr_error)
    VALUES(?,?,'page',?,'scan.jpg','image/jpeg',1,?,?,?, ?,?,?,?)`);
  insert.run('review-stuck',sessionId,0,'stuck-original','stuck-draft',stamp,stamp,'error','review','原页审校含有无法显示的阅读块，已保留识别稿。');
  insert.run('review-ready',sessionId,1,'ready-original','ready-draft',stamp,stamp,'complete','bilingual','');
  const text='A robin has feathers because it is a bird.';
  const plan={pageRole:'unknown',chapter:null,headings:[],boxes:[],version:3};
  await f.env.BUCKET.put('stuck-original',new Uint8Array([1]));
  await f.env.BUCKET.put('stuck-draft',JSON.stringify({text,paragraphs:[{text}],layoutPlan:plan}));
  await f.env.BUCKET.put('ready-draft',JSON.stringify({text:'A saved page.',paragraphs:[{text:'A saved page.',translation:'已保存的页面。'}]}));
  const status=async()=>(await f.call('scribe-mobile-upload',{action:'statusById',sessionId,summary:true},token)).data;
  assert.equal((await status()).ocrStatus,'processing');
  assert.equal((await status()).bilingualCount,1);
  const stored=()=>f.env.DB.raw.prepare("SELECT * FROM upload_files WHERE id='review-stuck'").get();
  assert.equal(stored().result_path,'stuck-draft');
  const library=f.env.DB.raw.prepare('SELECT library_id FROM upload_sessions WHERE id=?').get(sessionId).library_id;
  const reply=value=>Response.json({status:'completed',output_text:JSON.stringify(value)});
  await workOne(f.env,library,sessionId,{fetcher:async()=>reply([{kind:'paragraph'}])});
  assert.match(stored().ocr_error,/缺少原文/);
  f.env.DB.raw.prepare("UPDATE upload_files SET retry_at=0 WHERE id='review-stuck'").run();
  await workOne(f.env,library,sessionId,{fetcher:async(_,req)=>{
    const prompt=JSON.parse(req.body).input[0].content[0].text;
    assert.match(prompt,/上一次审校未通过.*缺少原文/);
    assert.match(prompt,/唯一顶层字段是 blocks/);
    return reply({blocks:[{type:'body',content:text}]});
  }});
  assert.equal(stored().ocr_stage,'translate');
  assert.equal((await status()).bilingualReady,false);
  await workOne(f.env,library,sessionId,{fetcher:async()=>reply(['知更鸟是鸟，因此有羽毛。'])});
  assert.equal((await status()).bilingualReady,true);
  assert.ok(await f.env.BUCKET.get('stuck-draft'));
  assert.equal(f.env.DB.raw.prepare("SELECT result_path FROM upload_files WHERE id='review-ready'").get().result_path,'ready-draft');
});

test('a false box inventory is rechecked against the original even after an earlier review failure',async t=>{
  const f=fixture(t),token=await owner(f);
  f.env.OPENAI_API_KEY='fixture';
  const {sessionId}=(await f.call('scribe-mobile-upload',{action:'create'},token)).data;
  const stamp=new Date().toISOString();
  f.env.DB.raw.prepare("UPDATE upload_sessions SET completed_at=?,file_count=1,ocr_status='processing' WHERE id=?").run(stamp,sessionId);
  f.env.DB.raw.prepare(`INSERT INTO upload_files(id,session_id,role,queue_order,name,mime,size,storage_path,result_path,uploaded_at,created_at,ocr_status,ocr_stage)
    VALUES('false-box',?,'page',0,'scan.jpg','image/jpeg',1,'original','draft',?,?,'pending','review')`).run(sessionId,stamp,stamp);
  const text='The sample should reflect the wider population.';
  const inventory={pageRole:'unknown',chapter:null,headings:[],boxes:[{id:'box1',role:'example',start:'A box that was not printed',end:'has no matching end in the original'}]};
  await f.env.BUCKET.put('original',new Uint8Array([1]));
  await f.env.BUCKET.put('draft',JSON.stringify({text,paragraphs:[{text}],layoutPlan:{...inventory,version:3},reviewFeedback:'Known previous validation error'}));
  const library=f.env.DB.raw.prepare('SELECT library_id FROM upload_sessions WHERE id=?').get(sessionId).library_id;
  const reply=value=>Response.json({status:'completed',output_text:JSON.stringify(value)});
  const blocks=[{kind:'paragraph',text,translation:'样本应当反映更广泛的总体。'}];
  await workOne(f.env,library,sessionId,{fetcher:async()=>reply(blocks)});
  assert.equal(f.env.DB.raw.prepare("SELECT ocr_stage FROM upload_files WHERE id='false-box'").get().ocr_stage,'layout');
  await workOne(f.env,library,sessionId,{fetcher:async(_,req)=>{
    const prompt=JSON.parse(req.body).input[0].content[0].text;
    assert.match(prompt,/重新确认原图是否真的有框/);
    assert.ok(!prompt.includes(inventory.boxes[0].start));
    return reply({...inventory,boxes:[{id:'box1',role:'outline',start:'',end:''}],blocks});
  }});
  const status=async()=>(await f.call('scribe-mobile-upload',{action:'statusById',sessionId},token)).data;
  assert.equal((await status()).bilingualReady,false);
  await workOne(f.env,library,sessionId,{fetcher:async(_,req)=>{
    const parts=JSON.parse(req.body).input[0].content;
    assert.match(parts[0].text,/只复核原图是否有真实内容框/);
    assert.match(parts[0].text,/脚注横线均不算框/);
    assert.ok(parts.some(part=>part.type==='input_image'));
    return reply({boxes:[]});
  }});
  assert.equal((await status()).bilingualReady,true);
  const saved=f.env.DB.raw.prepare("SELECT result_path FROM upload_files WHERE id='false-box'").get();
  const final=await (await f.env.BUCKET.get(saved.result_path)).json();
  assert.equal(final.paragraphs[0].translation,blocks[0].translation);
  assert.deepEqual(final.layoutPlan.boxes,[]);
});

test('saved frame review resumes by block number when a nearby statement has the same words',async t=>{
  const f=fixture(t),token=await owner(f);f.env.OPENAI_API_KEY='fixture';
  const {sessionId}=(await f.call('scribe-mobile-upload',{action:'create'},token)).data;
  const stamp=new Date().toISOString(),library=f.env.DB.raw.prepare('SELECT library_id FROM upload_sessions WHERE id=?').get(sessionId).library_id;
  f.env.DB.raw.prepare("UPDATE upload_sessions SET completed_at=?,file_count=1,ocr_status='partial' WHERE id=?").run(stamp,sessionId);
  f.env.DB.raw.prepare(`INSERT INTO upload_files(id,session_id,role,queue_order,name,mime,size,storage_path,result_path,uploaded_at,created_at,ocr_status,ocr_stage,ocr_error)
    VALUES('verified-box',?,'page',10,'page-11.jpg','image/jpeg',1,'verified-image','verified-checkpoint',?,?,'error','layout',?)`).run(sessionId,stamp,stamp,
      '已单独复核内容框，但框的边界仍无法与正文对齐。原图及识别稿已保留。');
  const paragraphs=[
    {kind:'paragraph',text:'A standard argument lists the premises followed by the conclusion.',translation:'标准论证先列前提，再列结论。'},
    {kind:'callout',text:'A standard argument lists the premises followed by the conclusion.',translation:'论证的标准形式是将前提列在结论之前。'},
    {kind:'paragraph',text:'Begin rewriting by identifying every claim in the original text.',translation:'开始改写时，先识别原文中的每项主张。'}
  ];
  const layoutPlan={version:3,pageRole:'continuation',chapter:null,headings:[],boxes:[]};
  await f.env.BUCKET.put('verified-image',new Uint8Array([1]));
  await f.env.BUCKET.put('verified-checkpoint',JSON.stringify({
    text:paragraphs.map(block=>block.text).join('\n\n'),paragraphs,layoutPlan,boxReviewBlocks:paragraphs
  }));
  const status=async()=>(await f.call('scribe-mobile-upload',{action:'statusById',sessionId},token)).data;
  assert.equal((await status()).ocrStatus,'processing');
  await workOne(f.env,library,sessionId,{fetcher:async(_,req)=>{
    const parts=JSON.parse(req.body).input[0].content;
    assert.match(parts[0].text,/\[2\] \(callout\) A standard argument/);
    assert.ok(parts.some(part=>part.type==='input_image'));
    return Response.json({status:'completed',output_text:JSON.stringify({boxes:[{id:'summary',role:'summary',firstBlock:99,lastBlock:99}]})});
  }});
  assert.equal((await status()).bilingualReady,false);
  await workOne(f.env,library,sessionId,{fetcher:async(_,req)=>{
    const parts=JSON.parse(req.body).input[0].content;
    assert.match(parts[0].text,/重新根据本页原图划分阅读块/);
    assert.ok(parts.some(part=>part.type==='input_image'));
    return Response.json({status:'completed',output_text:JSON.stringify({
      blocks:paragraphs,boxes:[{id:'summary',role:'summary',firstBlock:'2',lastBlock:'2'}]
    })});
  }});
  assert.equal((await status()).bilingualReady,true);
  const path=f.env.DB.raw.prepare("SELECT result_path FROM upload_files WHERE id='verified-box'").get().result_path;
  const final=await (await f.env.BUCKET.get(path)).json();
  assert.deepEqual(final.paragraphs.map(block=>block.groupId??null),[null,'summary',null]);
  assert.deepEqual(final.paragraphs.map(block=>block.translation),paragraphs.map(block=>block.translation));
});

test('legacy and new document readiness requires every page checkpoint, and failed translation keeps the batch out of reading',async t=>{
  const f=fixture(t),token=await owner(f);
  f.env.OPENAI_API_KEY='fixture';
  const opened=(await f.call('scribe-mobile-upload',{action:'create',title:'Two pages'},token)).data;
  const stamp=new Date().toISOString(),sessionId=opened.sessionId;
  f.env.DB.raw.prepare("UPDATE upload_sessions SET completed_at=?,file_count=2,ocr_status='complete' WHERE id=?").run(stamp,sessionId);
  const insert=f.env.DB.raw.prepare("INSERT INTO upload_files(id,session_id,role,queue_order,name,size,mime,storage_path,result_path,uploaded_at,created_at,ocr_status,ocr_stage) VALUES(?,?,'page',?,'scan.jpg',1,'image/jpeg',?,?,?,?,'complete','complete')");
  for(let n=0;n<2;n++){
    const text=n?'Translation still required.':'A saved translation.';
    await f.env.BUCKET.put('bi-result-'+n,JSON.stringify({text,paragraphs:[{text,translation:n?'':'已有译文。',translationChecked:true}]}));
    insert.run('bi-page-'+n,sessionId,n,'bi-original-'+n,'bi-result-'+n,stamp,stamp);
  }
  const getStatus=async ()=> (await f.call('scribe-mobile-upload',{action:'statusById',sessionId},token)).data;
  assert.equal((await getStatus()).bilingualReady,false);
  assert.equal((await f.call('scribe-mobile-upload',{action:'absorbById',sessionId,into:'other'},token)).status,409);
  const sync=await f.call('scribe-library',{action:'sync',changes:[]},token);
  assert.equal(sync.data.documents[0].processingState,'processing');
  const library=f.env.DB.raw.prepare('SELECT library_id FROM upload_sessions WHERE id=?').get(sessionId).library_id;
  await workOne(f.env,library,sessionId,{fetcher:async()=>assert.fail('Existing translation must be reused')});
  assert.equal((await getStatus()).bilingualCount,1);
  f.env.DB.raw.prepare("UPDATE upload_files SET attempts=4 WHERE id='bi-page-1'").run();
  const modelReply=value=>async()=>Response.json({status:'completed',output_text:JSON.stringify([value])});
  await workOne(f.env,library,sessionId,{fetcher:modelReply('Still in English')});
  assert.equal((await getStatus()).ocrStatus,'partial');
  assert.equal((await getStatus()).bilingualReady,false);
  await f.call('scribe-queue',{action:'retryBook',sessionId},token);
  await workOne(f.env,library,sessionId,{fetcher:modelReply('已完成的第二页译文。')});
  const ready=await getStatus();
  assert.equal(ready.bilingualReady,true);assert.equal(ready.bilingualCount,2);
  const {sourcePages,completed}=(await f.call('document-pages',{sessionId},token)).data;
  assert.equal(completed,2);
  assert.deepEqual(sourcePages.map(p=>p.paragraphs[0].translation),['已有译文。','已完成的第二页译文。']);
});

test('rate limiting switches import work to the backup model and does not keep requesting a cooled model',async t=>{
  const f=fixture(t);await owner(f);
  f.env.OPENAI_API_KEY='fixture';
  const account=f.env.DB.raw.prepare("SELECT * FROM accounts WHERE role='owner'").get();
  const models=[];
  const fetcher=async(_url,request)=>{
    const {model}=JSON.parse(request.body);
    models.push(model);
    if(model==='gpt-6-luna')return Response.json({error:{code:'rate_limit_exceeded'}},{status:429,headers:{'Retry-After':'30'}});
    return Response.json({status:'completed',output_text:'Recovered'});
  };
  for(let n=0;n<2;n++){
    assert.equal(await requestAI(f.env,account.library_id,'OCR fixture',[{type:'input_image',image_url:'data:image/png;base64,AA=='}],{allowFallback:true,fetcher}),'Recovered');
  }
  assert.deepEqual(models,['gpt-6-luna','gpt-5.4-mini','gpt-5.4-mini']);
  assert.equal(f.env.DB.raw.prepare('SELECT COUNT(*) AS n FROM scribe_ai_queue_control').get().n,0);
  await assert.rejects(()=>requestAI(f.env,account.library_id,'Translation fixture',[],{allowFallback:true,fetcher:async()=>Response.json({error:{code:'rate_limit_exceeded'}},{status:429,headers:{'Retry-After':'30'}})}),/保存进度/);
  assert.ok(f.env.DB.raw.prepare('SELECT resume_at FROM scribe_ai_queue_control WHERE id=1').get().resume_at>Date.now());
});


test('rate reset headers are honored, including windows longer than five minutes',()=>{
  assert.equal(retryDelay(new Headers({'Retry-After':'360','x-ratelimit-remaining-tokens':'0','x-ratelimit-reset-tokens':'6m30s'})),391000);
  assert.equal(retryDelay(new Headers({'Retry-After':'15','x-ratelimit-remaining-tokens':'1000','x-ratelimit-reset-tokens':'6m'})),16000);
  assert.equal(retryDelay(new Headers()),61000);
});

test('missing primary plus cooling backup reports temporary pacing, not model access failure',async t=>{
  const f=fixture(t),token=await owner(f);f.env.OPENAI_API_KEY='fixture';
  const library=f.env.DB.raw.prepare('SELECT library_id FROM accounts').get().library_id;
  f.env.DB.raw.prepare('INSERT INTO request_limits(key,start,count) VALUES(?,?,1)').run('ai-model-cooldown:cloud:gpt-5.4-mini',Date.now()+60000);
  await assert.rejects(()=>requestAI(f.env,library,'fixture',[],{allowFallback:true,fetcher:async()=>Response.json({error:{code:'model_not_found'}},{status:404})}),e=>e.status===429&&Number.isFinite(e.retryAfterMs));
});

test('30 pages complete with two validated model passes per page, including stored bilingual output',async t=>{
  const f=fixture(t),root=await owner(f);f.env.OPENAI_API_KEY='fixture';
  const {sessionId}=(await f.call('scribe-mobile-upload',{action:'create',title:'Bilingual throughput'},root)).data;
  const library=f.env.DB.raw.prepare('SELECT library_id FROM accounts').get().library_id;
  const stamp=new Date().toISOString();
  f.env.DB.raw.prepare("UPDATE upload_sessions SET completed_at=?,file_count=30,ocr_status='processing' WHERE id=?").run(stamp,sessionId);
  for(let n=0;n<30;n++){
    await f.env.BUCKET.put('test/'+n,new Uint8Array([n]));
    f.env.DB.raw.prepare("INSERT INTO upload_files(id,session_id,role,queue_order,name,size,mime,storage_path,uploaded_at,created_at) VALUES(?,?,'page',?,?,1,'image/jpeg',?,?,?)").run('two-pass-'+n,sessionId,n,n+'.jpg','test/'+n,stamp,stamp);
  }
  let calls=0;
  const fetcher=async(_url,request)=>{
    calls++;const body=JSON.parse(request.body),content=body.input[0].content;
    assert.ok(body.max_output_tokens>=4096&&body.max_output_tokens<=16000);
    assert.ok(content[1],'Both passes retain image evidence');
    const n=atob(content[1].image_url.split(',')[1]).charCodeAt(0);
    const text='Arguments on page '+n+' have premises and a conclusion.';
    if(content[0].text.includes('结构勘验员'))return Response.json({output_text:JSON.stringify({pageRole:'unknown',chapter:null,headings:[],boxes:[],draft:text})});
    assert.match(content[0].text,/translation 字段/);
    return Response.json({output_text:JSON.stringify([{kind:'paragraph',text,translation:'第 '+n+' 页的论证具有前提与结论。'}])});
  };
  for(let wave=0;wave<18;wave++)await Promise.all(Array.from({length:4},()=>workOne(f.env,library,sessionId,{fetcher})));
  assert.equal(calls,60);
  const status=(await f.call('scribe-mobile-upload',{action:'statusById',sessionId,summary:true},root)).data;
  assert.equal(status.bilingualReady,true);assert.equal(status.bilingualCount,30);
  const files=f.env.DB.raw.prepare('SELECT * FROM upload_files WHERE session_id=? ORDER BY queue_order').all(sessionId);
  for(const [n,file]of files.entries()){
    const saved=await (await f.env.BUCKET.get(file.result_path)).json();
    assert.equal(saved.paragraphs[0].translation,'第 '+n+' 页的论证具有前提与结论。');
  }
});

test('temporary throttling never spends page validation attempts or stops other pages; saved review resumes',async t=>{
  const f=fixture(t),root=await owner(f);f.env.OPENAI_API_KEY='fixture';
  const {sessionId}=(await f.call('scribe-mobile-upload',{action:'create'},root)).data;
  const library=f.env.DB.raw.prepare('SELECT library_id FROM accounts').get().library_id;
  const stamp=new Date().toISOString();
  f.env.DB.raw.prepare("UPDATE upload_sessions SET completed_at=?,file_count=1,ocr_status='processing' WHERE id=?").run(stamp,sessionId);
  await f.env.BUCKET.put('text-fixture',JSON.stringify({text:'This is a saved sentence.',paragraphs:[{text:'This is a saved sentence.',translation:''}]}));
  f.env.DB.raw.prepare("INSERT INTO upload_files(id,session_id,role,queue_order,name,size,mime,storage_path,uploaded_at,created_at,result_path,ocr_stage) VALUES('rate-page',?,'page',0,'page.jpg',1,'image/jpeg','original',?,?,'text-fixture','translate')").run(sessionId,stamp,stamp);
  const fetcher=async()=>Response.json({error:{code:'rate_limit_exceeded'}},{status:429,headers:{'Retry-After':'60'}});
  for(let n=0;n<5;n++){
    f.env.DB.raw.exec("DELETE FROM scribe_ai_queue_control; DELETE FROM request_limits WHERE key LIKE 'ai-model-cooldown:%'; UPDATE upload_files SET retry_at=0");
    await workOne(f.env,library,sessionId,{fetcher});
    const file=f.env.DB.raw.prepare("SELECT * FROM upload_files WHERE id='rate-page'").get();
    assert.equal(file.attempts,0);assert.equal(file.ocr_status,'retry');assert.equal(file.result_path,'text-fixture');assert.equal(file.ocr_stage,'translate');
  }
  f.env.DB.raw.exec("DELETE FROM scribe_ai_queue_control; DELETE FROM request_limits WHERE key LIKE 'ai-model-cooldown:%'; UPDATE upload_files SET retry_at=0");
  await workOne(f.env,library,sessionId,{fetcher:async()=>Response.json({output_text:'["这是一个已保存的句子。"]'})});
  assert.equal(f.env.DB.raw.prepare("SELECT ocr_status FROM upload_files WHERE id='rate-page'").get().ocr_status,'complete');
  assert.equal(f.env.DB.raw.prepare("SELECT COUNT(*) AS n FROM request_limits WHERE key='ai-wait:rate-page'").get().n,0);
  f.env.DB.raw.exec("UPDATE upload_files SET ocr_status='error',ocr_error='AI 服务连续限流。可从已保存的阶段重试。'");
  await queueLegacyTranslations(f.env,library);
  assert.equal(f.env.DB.raw.prepare("SELECT ocr_status FROM upload_files WHERE id='rate-page'").get().ocr_status,'retry');
});

test('saved local OCR needs only one image pass for verified structure and bilingual text',async t=>{
  const f=fixture(t),root=await owner(f);f.env.OPENAI_API_KEY='fixture';
  const {sessionId}=(await f.call('scribe-mobile-upload',{action:'create'},root)).data;
  const library=f.env.DB.raw.prepare('SELECT library_id FROM accounts').get().library_id,stamp=new Date().toISOString();
  f.env.DB.raw.prepare("UPDATE upload_sessions SET completed_at=?,file_count=1,ocr_status='processing' WHERE id=?").run(stamp,sessionId);
  const text='Definition of arguments\n\nAn argument contains premises and a conclusion.';
  await f.env.BUCKET.put('local-draft',JSON.stringify({text,paragraphs:[{text:'Definition of arguments'},{text:'An argument contains premises and a conclusion.'}]}));
  await f.env.BUCKET.put('original',new Uint8Array([1]));
  f.env.DB.raw.prepare("INSERT INTO upload_files(id,session_id,role,queue_order,name,size,mime,storage_path,uploaded_at,created_at,result_path,ocr_stage) VALUES('local-page',?,'page',0,'page.jpg',1,'image/jpeg','original',?,?,'local-draft','review')").run(sessionId,stamp,stamp);
  let calls=0;
  await workOne(f.env,library,sessionId,{fetcher:async(_url,request)=>{
    calls++;assert.match(JSON.parse(request.body).input[0].content[0].text,/已有独立文字初稿/);
    return Response.json({output_text:JSON.stringify({pageRole:'unknown',chapter:null,headings:[{text:'Definition of arguments',level:1}],boxes:[{id:'definition',role:'definition',start:'An argument contains premises',end:'premises and a conclusion'}],blocks:[{kind:'heading',level:1,text:'Definition of arguments',translation:'论证的定义'},{kind:'paragraph',text:'An argument contains premises and a conclusion.',translation:'论证包含前提与结论。'}]})});
  }});
  assert.equal(calls,1);
  const file=f.env.DB.raw.prepare("SELECT * FROM upload_files WHERE id='local-page'").get();
  assert.equal(file.ocr_stage,'bilingual');assert.equal(file.ocr_status,'complete');
  const result=await(await f.env.BUCKET.get(file.result_path)).json();
  assert.equal(result.paragraphs[0].kind,'heading');assert.equal(result.paragraphs[1].boxRole,'definition');
  assert.ok(result.paragraphs.every(p=>p.translation));
});


test('inactive billing stops repeated requests and resumes saved stages only after a successful owner probe',async t=>{
  const f=fixture(t),root=await owner(f);f.env.OPENAI_API_KEY='test-only';
  const account=f.env.DB.raw.prepare("SELECT * FROM accounts WHERE role='owner'").get();
  const session=(await f.call('scribe-mobile-upload',{action:'create'},root)).data.sessionId;
  const now=new Date().toISOString();
  f.env.DB.raw.prepare("UPDATE upload_sessions SET completed_at=?,file_count=3 WHERE id=?").run(now,session);
  const insert=f.env.DB.raw.prepare("INSERT INTO upload_files(id,session_id,role,queue_order,name,size,mime,storage_path,uploaded_at,created_at,ocr_status,ocr_stage,result_path,ocr_error) VALUES(?,?,'page',?, ?,1,'image/jpeg',?,?,?,'pending','translate',?, '')");
  for(let i=0;i<3;i++)insert.run('billing-page-'+i,session,i,'page.jpg','fixture/'+i,now,now,'fixture/saved-result.json');
  let requests=0;
  const failing=async()=>{requests++;return Response.json({error:{code:'billing_not_active'}},{status:429});};
  await assert.rejects(()=>requestAI(f.env,account.library_id,'test',[],{fetcher:failing}),/未启用计费/);
  await assert.rejects(()=>requestAI(f.env,account.library_id,'test',[],{fetcher:failing}),/未启用计费/);
  const stopped=await workOne(f.env,account.library_id,session,{fetcher:failing});
  assert.equal(stopped.blocked.code,'billing_not_active');assert.equal(requests,1);
  const status=(await f.call('scribe-mobile-upload',{action:'statusById',sessionId:session},root)).data;
  assert.equal(status.aiBlocked.code,'billing_not_active');assert.equal(status.bilingualReady,false);
  const rows=f.env.DB.raw.prepare('SELECT * FROM upload_files ORDER BY queue_order').all();
  assert.ok(rows.every(row=>row.ocr_status==='error'&&row.ocr_stage==='translate'&&row.result_path==='fixture/saved-result.json'));
  f.env.DB.raw.prepare("UPDATE upload_files SET ocr_error='translation validation failed' WHERE id='billing-page-1'").run();
  f.env.DB.raw.prepare("UPDATE upload_files SET ocr_error='AI 服务超过 30 分钟未恢复，请管理员检查模型可用额度；原件及已完成进度保留。' WHERE id='billing-page-2'").run();
  const failedProbe=await checkAIConnection(f.env,account,{fetcher:failing});assert.equal(failedProbe.resumed,false);
  assert.equal((await f.call('scribe-ai-settings',{action:'get'},root)).data.blocked.code,'billing_not_active');
  const success=await checkAIConnection(f.env,account,{fetcher:async()=>Response.json({status:'completed',output_text:'OK'})});
  assert.equal(success.resumed,true);
  assert.equal((await f.call('scribe-ai-settings',{action:'get'},root)).data.blocked,null);
  const restored=f.env.DB.raw.prepare('SELECT * FROM upload_files ORDER BY queue_order').all();
  assert.equal(restored[0].ocr_status,'pending');assert.equal(restored[0].ocr_stage,'translate');
  assert.equal(restored[2].ocr_status,'pending');assert.equal(restored[2].ocr_stage,'translate');assert.equal(restored[2].result_path,'fixture/saved-result.json');
  assert.equal(restored[1].ocr_status,'error');assert.equal(restored[1].ocr_error,'translation validation failed');
});


test('compatible API verifies image/layout/translation/definitions before activating and keeps the active service on failure',async t=>{
 const f=fixture(t);await owner(f);const account=f.env.DB.raw.prepare("SELECT * FROM accounts WHERE role='owner'").get();
 const options={action:'save',provider:'compatible',endpoint:'https://api.moonshot.cn/v1',protocol:'chat',parallelism:2,ocrModel:'vision-model',textModel:'text-model',apiKey:'test-custom-key-12345'};
 const seen=[];
 const fetcher=async(url,req)=>{const body=JSON.parse(req.body);seen.push(body);assert.equal(url,'https://api.moonshot.cn/v1/chat/completions');assert.equal(req.headers.Authorization,'Bearer test-custom-key-12345');assert.equal(body.input,undefined);return successfulProbe(url,req);};
 const saved=await aiSettingsAction(f.env,account,options,{fetcher});assert.equal(saved.activated,true);assert.equal(saved.verification.checks.length,4);
 assert.equal(seen.filter(b=>b.messages[0].content.some(p=>p.type==='image_url'&&p.image_url.url.startsWith('data:image/png;base64,'))).length,2);
 const snapshot=f.env.DB.raw.prepare('SELECT settings FROM scribe_ai_settings').get().settings;
 assert.ok(!snapshot.includes('test-custom-key-12345'));
 const rejected=await aiSettingsAction(f.env,account,{...options,ocrModel:'text-only',apiKey:''},{fetcher:async()=>Response.json({choices:[{finish_reason:'stop',message:{content:'I cannot see images'}}]})});
 assert.equal(rejected.activated,false);assert.equal(rejected.verification.passed,false);
 assert.equal(f.env.DB.raw.prepare('SELECT settings FROM scribe_ai_settings').get().settings,snapshot);
 const billing=await aiSettingsAction(f.env,account,{...options,apiKey:''},{fetcher:async()=>Response.json({error:{code:'billing_not_active'}},{status:429})});
 assert.equal(billing.activated,false);assert.equal(f.env.DB.raw.prepare("SELECT COUNT(*) AS n FROM request_limits WHERE key LIKE 'ai-provider-block:%'").get().n,0);
 await assert.rejects(()=>aiSettingsAction(f.env,account,{...options,endpoint:'https://dashscope.aliyuncs.com/compatible-mode/v1',apiKey:''},{fetcher}),/密钥/);
});

test('Qianwen auto-selects one permitted model without a catalog and keeps valid settings on provider errors',async t=>{
 const f=fixture(t);await owner(f);const account=f.env.DB.raw.prepare("SELECT * FROM accounts WHERE role='owner'").get();
 const endpoint='https://maas.qianwenaiapi.com/compatible-mode/v1';
 const options={action:'save',provider:'compatible',endpoint,protocol:'chat',parallelism:2,autoModel:true,apiKey:'test-qianwen-key'};
 const calls=[];
 const saved=await aiSettingsAction(f.env,account,options,{fetcher:async(url,request)=>{
   assert.equal(url,endpoint+'/chat/completions');assert.equal(request.method,'POST');
   assert.equal(request.redirect,'manual');assert.equal(request.headers.Authorization,'Bearer test-qianwen-key');
   const {model,enable_thinking}=JSON.parse(request.body);calls.push(model);
   assert.equal(enable_thinking,false);
   if(model==='qwen3-vl-plus')return Response.json({code:'ModelNotFound'},{status:404});
   return successfulProbe(url,request);
 }});
 assert.equal(saved.activated,true);
 assert.equal(saved.ocrModel,'qwen3.7-plus');
 assert.ok(['ocrModel','reviewModel','textModel','studyModel'].every(field=>saved[field]===saved.ocrModel));
 assert.deepEqual(calls,['qwen3-vl-plus',...Array(4).fill(saved.ocrModel)]);
 const snapshot=f.env.DB.raw.prepare('SELECT settings FROM scribe_ai_settings').get().settings;
 for(const [code,status,expected] of [['InvalidApiKey',401,/API Key 无效/],['Arrearage',403,/欠费/]]){
   let attempts=0;
   const rejected=await aiSettingsAction(f.env,account,options,{fetcher:async()=>{
     attempts++;return Response.json({code,message:'service-internal-message'},{status});
   }});
   assert.equal(rejected.activated,false);assert.equal(attempts,1);
   assert.match(rejected.verification.checks[0].error,expected);
   assert.doesNotMatch(JSON.stringify(rejected),/service-internal-message|test-qianwen-key/);
   assert.equal(f.env.DB.raw.prepare('SELECT settings FROM scribe_ai_settings').get().settings,snapshot);
 }
});

test('generic compatible model discovery uses image capability and keeps credentials on the trusted endpoint',async t=>{
 const f=fixture(t);await owner(f);const account=f.env.DB.raw.prepare("SELECT * FROM accounts WHERE role='owner'").get();
 const endpoint='https://api.moonshot.cn/v1';
 const result=await aiSettingsAction(f.env,account,{action:'save',provider:'compatible',endpoint,protocol:'chat',parallelism:2,apiKey:'test-model-list-key'},{fetcher:async(url,request)=>{
   if(url===endpoint+'/models'){
     assert.equal(request.redirect,'manual');assert.equal(request.headers.Authorization,'Bearer test-model-list-key');
     return Response.json({data:[{id:'text-only',input_modalities:['text']},{id:'my-multimodal-model',input_modalities:['text','image']}]});
   }
   assert.equal(url,endpoint+'/chat/completions');
   assert.equal(JSON.parse(request.body).model,'my-multimodal-model');
   return successfulProbe(url,request);
 }});
 assert.equal(result.activated,true);assert.equal(result.studyModel,'my-multimodal-model');
});

test('API endpoints reject private or deceptive hosts and accept official workspace URLs',()=>{
 for(const value of ['http://api.moonshot.cn/v1','https://127.0.0.1/v1','https://maas.qianwenaiapi.com.evil.test/compatible-mode/v1','https://evil.maas.qianwenaiapi.com/compatible-mode/v1','https://api.moonshot.cn.evil.test/v1','https://user:pass@api.moonshot.cn/v1','https://api.moonshot.cn:8443/v1','https://api.moonshot.cn/v1?key=secret'])assert.throws(()=>normalizeEndpoint(value,'chat'));
 for(const suffix of ['','/','/chat/completions'])assert.equal(normalizeEndpoint('https://maas.qianwenaiapi.com/compatible-mode/v1'+suffix,'chat'),'https://maas.qianwenaiapi.com/compatible-mode/v1/chat/completions');
 assert.equal(normalizeEndpoint('https://abc.cn-beijing.maas.aliyuncs.com/compatible-mode/v1/','chat'),'https://abc.cn-beijing.maas.aliyuncs.com/compatible-mode/v1/chat/completions');
 assert.equal(normalizeEndpoint('https://api.openai.com/v1/responses','responses'),'https://api.openai.com/v1/responses');
});

test('chat adapter rejects truncated answers and never follows a redirect with API credentials',async t=>{
 const f=fixture(t);await owner(f);const account=f.env.DB.raw.prepare("SELECT * FROM accounts WHERE role='owner'").get();
 await aiSettingsAction(f.env,account,{action:'save',provider:'compatible',endpoint:'https://api.moonshot.cn/v1',protocol:'chat',parallelism:2,ocrModel:'vision',textModel:'text',apiKey:'test-custom-key-12345'},{fetcher:successfulProbe});
 await assert.rejects(()=>requestAI(f.env,account.library_id,'test',[],{fetcher:async()=>Response.json({choices:[{finish_reason:'length',message:{content:'partial'}}]})}),/未完整/);
 await assert.rejects(()=>requestAI(f.env,account.library_id,'test',[],{fetcher:async(_,req)=>{assert.equal(req.redirect,'manual');return new Response(null,{status:302,headers:{Location:'https://evil.test'}});}}),/重定向/);
});

test('a verified chat provider completes the actual image import pipeline with bilingual blocks',async t=>{
 const f=fixture(t),root=await owner(f),account=f.env.DB.raw.prepare("SELECT * FROM accounts WHERE role='owner'").get();
 await aiSettingsAction(f.env,account,{action:'save',provider:'compatible',endpoint:'https://api.moonshot.cn/v1',protocol:'chat',parallelism:2,ocrModel:'vision',textModel:'text',apiKey:'test-custom-key-12345'},{fetcher:successfulProbe});
 const session=(await f.call('scribe-mobile-upload',{action:'create'},root)).data.sessionId,time=new Date().toISOString();
 f.env.DB.raw.prepare('UPDATE upload_sessions SET completed_at=?,file_count=1 WHERE id=?').run(time,session);
 await f.env.BUCKET.put('fixture/page',new Uint8Array([1,2,3]));
 f.env.DB.raw.prepare("INSERT INTO upload_files(id,session_id,role,queue_order,name,size,mime,storage_path,uploaded_at,created_at) VALUES('integration-page',?,'page',0,'sample.png',3,'image/png','fixture/page',?,?)").run(session,time,time);
 const {sampleBlocks}=await import('./ai-probe-fixture.mjs');const {probeText}=await import('../worker/ai-probe-fixture.js');
 let calls=0;
 const fetcher=async(url,request)=>{calls++;assert.equal(url,'https://api.moonshot.cn/v1/chat/completions');const b=JSON.parse(request.body);assert.ok(b.messages[0].content.some(p=>p.type==='image_url'));
 const text=calls===1?JSON.stringify({pageRole:'unknown',chapter:null,headings:[],boxes:[],draft:probeText}):JSON.stringify(sampleBlocks);
 return Response.json({choices:[{finish_reason:'stop',message:{content:text}}]});};
 await workOne(f.env,account.library_id,session,{fetcher});await workOne(f.env,account.library_id,session,{fetcher});
 const status=(await f.call('scribe-mobile-upload',{action:'statusById',sessionId:session},root)).data;
 assert.equal(status.bilingualReady,true);assert.equal(status.bilingualCount,1);assert.equal(calls,2);
 const row=f.env.DB.raw.prepare("SELECT result_path FROM upload_files WHERE id='integration-page'").get();
 const result=await (await f.env.BUCKET.get(row.result_path)).json();assert.ok(result.paragraphs.every(p=>p.translation));
});

test('persistent browser sessions survive worker replacement, renew, migrate and revoke without JS credentials',async t=>{
  const f=fixture(t),legacy=await owner(f);
  const migrated=await f.req('/api/scribe-accounts',{action:'me',token:legacy,browserSession:true});
  assert.equal(migrated.status,200);assert.equal((await migrated.json()).cookieSession,true);
  assert.match(migrated.headers.get('set-cookie'),/HttpOnly; SameSite=Lax; Max-Age=2592000; Secure/);
  const login=await f.req('/api/scribe-accounts',{action:'login',username:'admin',password:'Test-owner-password-2026',browserSession:true});
  const data=await login.json();assert.equal(data.cookieSession,true);assert.equal(data.token,undefined);
  const cookie=login.headers.get('set-cookie').split(';')[0];assert.match(cookie,/^__Host-scribe-session=/);
  const sessionHash=await hash(cookie.split('=')[1]);
  f.env.DB.raw.prepare('UPDATE account_sessions SET expires_at=? WHERE token_hash=?').run(Date.now()+1000,sessionHash);
  const replacement=createWorker(()=>new Response('new deployment'));
  const renewed=await replacement.fetch(new Request('https://scribe.test/api/scribe-accounts',{method:'POST',headers:{'Content-Type':'application/json',cookie},body:JSON.stringify({action:'me',browserSession:true})}),f.env,{waitUntil(){}});
  assert.equal(renewed.status,200);assert.equal((await renewed.json()).user.username,'admin');
  assert.ok(f.env.DB.raw.prepare('SELECT expires_at FROM account_sessions WHERE token_hash=?').get(sessionHash).expires_at>Date.now()+29*86400000);
  assert.equal((await f.req('/api/scribe-library',{action:'sync',changes:[]},{cookie})).status,200);
  assert.equal((await f.req('/api/scribe-library',{action:'sync',changes:[],expectedAccountId:'previous-tab-account'},{cookie})).status,401);
  assert.equal((await f.req('/api/scribe-accounts',{action:'list'},{cookie,origin:'https://evil.test'})).status,403);
  assert.equal((await f.req('/api/scribe-accounts',{action:'me',token:'f'.repeat(64)},{cookie})).status,401);
  const logout=await f.req('/api/scribe-accounts',{action:'logout'},{cookie});assert.equal(logout.status,200);assert.match(logout.headers.get('set-cookie'),/Max-Age=0/);
  assert.equal((await f.req('/api/scribe-accounts',{action:'me'},{cookie})).status,401);
  f.env.DB.raw.prepare('UPDATE account_sessions SET expires_at=?').run(Date.now()-1);
  assert.equal((await f.req('/api/scribe-accounts',{action:'me',browserSession:true},{cookie:migrated.headers.get('set-cookie').split(';')[0]})).status,401);
});

test('review articles use the configured model and retry missing terms once',async t=>{
  const f=fixture(t);await owner(f);f.env.OPENAI_API_KEY='test-only';
  const account=f.env.DB.raw.prepare('SELECT * FROM accounts').get();
  const body={action:'passage',level:'B1',topic:'校园故事',targets:[{word:'art',meaning:'艺术',note:'private'},{word:'claim',meaning:'主张'}]};
  const sample={title:'Art in the park',paragraphs:['The students made a bold claim about the old park. Their partial plan was to bring more visitors there this summer.']};
  let calls=0;
  const fetcher=async(_,options)=>{
    assert.equal(JSON.parse(options.body).model,(await readAISettings(f.env)).studyModel);
    assert.match(options.body,/B1/);assert.match(options.body,/校园故事/);assert.doesNotMatch(options.body,/private/);
    return Response.json({status:'completed',output_text:JSON.stringify(sample).replace('partial',calls++===0?'partial':'art')});
  };
  const story=await studyAction(f.env,account,body,{fetcher});
  assert.equal(calls,2);assert.match(story.paragraphs[0],/art plan/);
  for(const invalid of [{level:'C4'},{topic:'unknown'},{targets:[]},{targets:Array(21).fill(body.targets[0])},{targets:[body.targets[0],{word:'Art',meaning:'重复'}]}]){
    await assert.rejects(studyAction(f.env,account,{...body,...invalid},{fetcher}),/检查生词/);
  }
  assert.equal(calls,2);
  await assert.rejects(studyAction(f.env,account,body,{fetcher:async()=>{
    calls++;return Response.json({status:'completed',output_text:JSON.stringify(sample)});
  }}),/完整性检查/);
  assert.equal(calls,4);
});

test('registered PDF text survives repeated layout failures, permits translation and only exports to its owner',async t=>{
  const f=fixture(t),root=await owner(f),other=await user(f,root,'separate-case-user');
  const {token,sessionId}=(await f.call('scribe-mobile-upload',{action:'create'},root)).data;
  const file={name:'page.jpg',mime:'image/jpeg',size:5,clientId:crypto.randomUUID()};
  const call=(action,extra={})=>f.call('scribe-mobile-upload',{action,token,...extra});
  assert.equal((await call('prepare',{manifest:{files:[file],originals:[]}})).status,200);
  const {fileId,uploadUrl}=(await call('sign',{...file,order:0})).data;
  await post(f.worker,f.env,uploadUrl+'&action=start','POST');
  await post(f.worker,f.env,uploadUrl+'&part=1','PUT','image',{'x-content-sha256':await hash('image')});
  await post(f.worker,f.env,uploadUrl+'&action=complete','POST');
  const textLayer=['The source text remains visible even before translation.'];
  assert.equal((await call('register',{fileId,textLayer})).status,200);
  await call('register',{fileId,textLayer:['A stale upload should not replace a saved draft.']});
  assert.equal((await call('complete')).status,200);
  const get=()=>f.env.DB.raw.prepare('SELECT * FROM upload_files WHERE id=?').get(fileId);
  assert.equal(get().ocr_stage,'review');
  const library=f.env.DB.raw.prepare('SELECT library_id FROM upload_sessions WHERE id=?').get(sessionId).library_id;
  f.env.OPENAI_API_KEY='test-only';
  const step=output_text=>workOne(f.env,library,sessionId,{fetcher:async()=>Response.json({output_text})});
  for(let i=0;i<5&&get().ocr_stage!=='translate';i++){
    f.env.DB.raw.prepare('UPDATE upload_files SET retry_at=0 WHERE id=?').run(fileId);
    await step('invalid JSON');
  }
  assert.equal(get().ocr_stage,'translate');
  await step('["译文完成前也能阅读原文。"]');
  assert.equal(get().ocr_status,'error');
  assert.equal((await call('status')).data.bilingualReady,false);
  const saved=await (await f.env.BUCKET.get(get().result_path)).json();
  assert.equal(saved.layoutFallback,true);assert.equal(saved.text,textLayer[0]);
  assert.equal(saved.paragraphs[0].translation,'译文完成前也能阅读原文。');
  const exportData=async key=>(await f.call('scribe-queue',{action:'layoutCases'},key)).data.cases;
  assert.deepEqual(await exportData(other.token),[]);
  const cases=await exportData(root);assert.equal(cases.length,1);
  assert.equal(cases[0].paragraphs[0].text,textLayer[0]);assert.ok(cases[0].attempts>=2);
});
test('partial translations are retained at their positions while only missing text is retried',async t=>{
  const f=fixture(t);await owner(f);f.env.OPENAI_API_KEY='test-only';
  const library=f.env.DB.raw.prepare('SELECT library_id FROM accounts').get().library_id;
  const first=await translateResult(f.env,library,{paragraphs:[{text:'Keep the premise.'},{text:'State the claim.'}]},'test',{fetcher:async()=>Response.json({output_text:'["保留前提。",""]'})});
  assert.equal(first.paragraphs[0].translation,'保留前提。');
  const second=await translateResult(f.env,library,first,'test',{fetcher:async(_,options)=>{
    assert.doesNotMatch(options.body,/Keep the premise/);return Response.json({output_text:'["提出论点。"]'});
  }});
  assert.deepEqual(second.paragraphs.map(p=>p.translation),['保留前提。','提出论点。']);
});
