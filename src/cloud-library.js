import {localEntries,fingerprint,applyEntries,stampPageUrls} from './sync-state.js';
import {readBackupPayload,mergeBackup,summarizeRestore} from './restore-backup.js';
import {uploadCloudFile,retry} from './upload-engine.js';
import {captureActivity,applyActivity} from './study-counters.js';
import {MAX_AI_LANES} from './queue-parallelism.js';
import {portableBackup} from './portable-backup.js';

const STATE='scribe-local-v1',KEY='scribe-library-key',META='scribe-sync-meta-v1';
const nativeSet=Storage.prototype.setItem;
const read=(key,fallback)=>{try{return JSON.parse(localStorage.getItem(key))||fallback;}catch{return fallback;}};
const write=(key,value)=>nativeSet.call(localStorage,key,JSON.stringify(value));
const pause=ms=>new Promise(resolve=>setTimeout(resolve,ms));

export function installLibrary(cloud, {betaRequired=true}={}) {
  let metadata=read(META,{}),pending={},busy=false,dirty=false,applying=false,readyPromise=null,generation=0;
  let indicator,refreshButton,betaBlocked=false;
  let knownEntries,knownDocuments={};
  let providerUnavailable=false,activeWorkers=0,parallelism=4,nextProbeAt=0,syncTimer,textRecovery;
  const processingSessions=new Map();
  let draftAssistance=null,sessionCursor=0;
  function requestSync(delay){
    syncTimer??=setTimeout(()=>{syncTimer=undefined;sync().catch(()=>{});},delay);
  }
  function processNext(){
    if(providerUnavailable||cloud.provider!=='sites'||!cloud.account?.token()||Date.now()<nextProbeAt)return;
    const watched=[...processingSessions.entries()].filter(([,state])=>state.process).map(([id])=>id);
    const fromLibrary=(read(STATE,{}).docs||[]).find(doc=>doc.cloudSessionId&&doc.processingState==='processing')?.cloudSessionId;
    const sessions=watched.length?watched:fromLibrary?[fromLibrary]:[];
    if(!sessions.length)return;
    const slots=parallelism-activeWorkers;
    for(let slot=0;slot<slots;slot++){
      const sessionId=sessions[sessionCursor++%sessions.length];
      activeWorkers++;
      cloud.callFunction('scribe-queue',{action:'processNext',sessionId}).then(result=>{
        if(Number.isInteger(result.parallelism)&&result.parallelism>=1&&result.parallelism<=MAX_AI_LANES)parallelism=result.parallelism;
        if(result.blocked)providerUnavailable=true;
        if(result.worked){
          if(!processingSessions.size)requestSync(7000);
        }else{
          const delay=result.retryAfterMs|| (activeWorkers>1?500:2200);
          nextProbeAt=Math.max(nextProbeAt,Date.now()+delay);
          if(!processingSessions.size)requestSync(3000);
        }
      }).catch(()=>{nextProbeAt=Math.max(nextProbeAt,Date.now()+3500);})
        .finally(()=>{activeWorkers--;processNext();});
    }
  }
  function assistDrafts(sessionId,totalPages){
    if(draftAssistance||textRecovery||document.hidden||(navigator.hardwareConcurrency||0)<6||totalPages<12)return;
    const deadline=Date.now()+45000;
    const start=async()=>{
      const {files}=await cloud.callFunction('scribe-mobile-upload',{action:'assistPages',sessionId});
      if(!files.length)return;
      const {restoreMissingText}=await import('./local-ocr.js');
      const lanes=navigator.hardwareConcurrency>=8?2:1;
      await Promise.allSettled(Array.from({length:lanes},(_,lane)=>restoreMissingText(cloud,sessionId,
        files.filter((_,index)=>index%lanes===lane),null,{assist:true,
          shouldContinue:()=>Date.now()<deadline&&!document.hidden&&!providerUnavailable})));
    };
    draftAssistance=start().catch(()=>{}).finally(()=>{draftAssistance=null;});
  }
  window.addEventListener('scribe-ai-restored',()=>{providerUnavailable=false;nextProbeAt=0;processNext();});
  if(cloud.provider==='sites'){
    setInterval(processNext,1000);
    document.addEventListener('visibilitychange',()=>{processNext();});
  }
  const say=message=>{if(indicator)indicator.textContent=message;};
  const key=()=>localStorage.getItem(KEY)||'';
  const betaKey=()=>{try{return JSON.parse(localStorage.getItem('scribe-beta-session')||'null')?.libraryKey||'';}catch{return '';}};
  let creatingLibrary=null,createRetryAt=0,createFailure=null;
  function betaRequiredError(){
    const error=new Error('云端需要内测码：请在「导入文献」页顶部输入内测码，然后重试。');
    error.code='BETA_REQUIRED';
    return error;
  }
  async function ensureLibrary(){
    if(cloud.account){const token=cloud.account.token();if(!token)throw Object.assign(new Error('请先登录。'),{status:401});return token;}
    if(key()) return key();
    // 优先沿用已有凭证；临时免码模式也不切换书库、不清理用户数据。
    const fromBeta=betaKey();
    if(fromBeta){nativeSet.call(localStorage,KEY,fromBeta);metadata={};write(META,metadata);return fromBeta;}
    if(betaRequired)throw betaRequiredError();
    if(creatingLibrary)return creatingLibrary;
    if(createFailure&&Date.now()<createRetryAt)throw createFailure;
    const epoch=generation;
    creatingLibrary=(async()=>{
      try{
        const result=await cloud.callFunction('scribe-library',{action:'create'});
        if(!/^[a-f0-9]{64}$/.test(result?.libraryKey||''))throw new Error('云端未返回有效的书库凭证，请部署最新的 scribe-library 后重试。');
        if(epoch!==generation)throw new Error('工作区已切换，请重试连接。');
        if(key())return key();
        nativeSet.call(localStorage,KEY,result.libraryKey);metadata={};write(META,metadata);
        createFailure=null;createRetryAt=0;
        return result.libraryKey;
      }catch(error){
        if(error.status===403){
          const unavailable=new Error('页面已取消内测码限制，但云端仍在使用旧的准入设置。请部署最新 scribe-library；本机阅读和学习不受影响。');
          unavailable.code='TEST_ACCESS_NOT_DEPLOYED';error=unavailable;
        }
        createFailure=error;createRetryAt=Date.now()+30000;throw error;
      }finally{creatingLibrary=null;}
    })();
    return creatingLibrary;
  }
  async function libraryCall(action,body={}){
    return cloud.callFunction('scribe-library',{action,libraryKey:await ensureLibrary(),...body});
  }
  async function setBookTrash(sessionId,trashed){
    const {entry,accepted}=await libraryCall(trashed?'trash':'restore',{sessionId});
    if(!accepted||!entry)throw new Error('云端未确认书库变更，请再试一次。');
    while(busy)await pause(75);
    const entryKey='doc:'+entry.entry_id;
    if((metadata[entryKey]?.revision||0)<=entry.revision){
      const next=applyEntries(read(STATE,{}),[entry]);
      if(trashed&&next.activeDocId===entry.entry_id)next.activeDocId=next.docs[0]?.id||null;
      applying=true;
      try{write(STATE,next);}finally{applying=false;}
      metadata[entryKey]={kind:'doc',id:entry.entry_id,revision:entry.revision,fingerprint:fingerprint({value:entry.value})};
      knownEntries={...knownEntries,[entryKey]:entry.revision};
      delete knownDocuments[entry.entry_id];delete pending[entryKey];
      safeWrite(META,metadata);safeWrite('scribe-sync-pending',pending);
      window.dispatchEvent(new Event('scribe-cloud-updated'));
    }
    if(!trashed)sync().catch(()=>{});
  }
  // 短指纹：只用来判断“内容有没有变”，不参与云端合并，因此不需要整份内容。
  function shortPrint(value){
    const text=typeof value==='string'?value:JSON.stringify(value);
    let hash=5381;
    for(let index=0;index<text.length;index+=1) hash=((hash<<5)+hash+text.charCodeAt(index))|0;
    return (hash>>>0).toString(36)+':'+text.length;
  }
  function collect(){
    if(applying || !key()) return;
    const entries=localEntries(read(STATE,{}));
    for(const id of Object.keys(pending))if(!entries.has(id)&&!metadata[id])delete pending[id];
    for(const [id,entry] of entries){
      if(fingerprint(entry)!==metadata[id]?.fingerprint) pending[id]={kind:entry.kind,id:entry.id,deleted:false,revision:metadata[id]?.revision||0,print:shortPrint(entry.value)};
    }
    for(const [id,known] of Object.entries(metadata)){
      if(!entries.has(id) && known.fingerprint!=='deleted') pending[id]={kind:known.kind,id:known.id,deleted:true,revision:known.revision,print:'deleted'};
    }
    safeWrite('scribe-sync-pending',pending);
  }
  // 发送前把引用补成真正的值（内容取自当前状态，永远是最新的）。
  function withValues(changes){
    const entries=localEntries(read(STATE,{}));
    return changes.map(change=>{
      const entry=entries.get(change.kind+':'+change.id);
      return {kind:change.kind,id:change.id,deleted:change.deleted===true,revision:change.revision||0,
        value:change.deleted?null:(entry?entry.value:null),print:change.print};
    });
  }
  let timer;
  Storage.prototype.setItem=function(name,value){
    nativeSet.call(this,name,value);
    if(this===localStorage && name===STATE && !applying){collect();clearTimeout(timer);timer=setTimeout(()=>sync().catch(()=>{}),800);}
  };
  // 切换到另一个书库（同步码或内测码带来的钥匙）：先给当前工作区留一份可回滚的备份，
  // 再把本机内容替换成新书库的内容。本机旧内容仍在原书库与备份里，不会被抹掉。
  async function joinLibrary(value,{reload=true}={}){
    if(cloud.account)throw new Error('书库由账号绑定，请退出后登录另一个账号；旧书库只能由管理员分配。');
    const next=String(value||'').trim().toLowerCase();
    if(!/^[a-f0-9]{64}$/i.test(next))throw new Error('同步码格式不正确。');
    if(next===key())return {switched:false};
    await cloud.callFunction('scribe-library',{action:'validate',libraryKey:next});
    await sync();
    write('scribe-last-workspace',{libraryKey:key(),state:read(STATE,{}),metadata,pending});
    generation++;knownEntries=undefined;knownDocuments={};
    nativeSet.call(localStorage,KEY,next);metadata={};pending={};write(META,{});write('scribe-sync-pending',{});
    const local=read(STATE,{});local.docs=[];local.cards=[];local.deletedDocs=[];write(STATE,local);
    const cloudState=await libraryCall('sync',{changes:[]});
    applying=true;write(STATE,applyEntries(local,cloudState.entries,stampPageUrls(cloudState.documents)));applying=false;
    for(const row of cloudState.entries) metadata[row.kind+':'+row.entry_id]={kind:row.kind,id:row.entry_id,revision:row.revision,fingerprint:row.deleted?'deleted':fingerprint({value:row.value})};
    write(META,metadata);
    if(reload)location.reload();
    return {switched:true};
  }
  // 这些键都是可重建的辅助数据（待发镜像、指纹表、冲突副本）。
  // 浏览器存储写满时（Safari 无痕、配额耗尽）绝不能因此中断上传与同步。
  let storagePressure = '';
  function safeWrite(name, value) {
    try { nativeSet.call(localStorage, name, JSON.stringify(value)); storagePressure = ''; return true; }
    catch (error) {
      storagePressure = (error && error.message) || '本机存储写入失败';
      console.warn('[scribe] 本机存储写入失败（' + name + '）：' + storagePressure);
      try { window.dispatchEvent(new Event('scribe-storage-pressure')); } catch { /* 忽略 */ }
      return false;
    }
  }
  const storageState = () => storagePressure;
  function backupConflict(change){
    const conflicts=read('scribe-sync-conflicts',[]);
    conflicts.push({...change,savedAt:new Date().toISOString()});write('scribe-sync-conflicts',conflicts.slice(-100));
  }
  async function sync(){
    if(busy) {dirty=true;while(busy)await pause(100);return sync();}
    busy=true;dirty=false;
    const epoch=generation;
    let succeeded=false;
    try {
      await ensureLibrary();collect();say('正在同步…');      const queued=Object.values(pending).slice(0,100);
      const sending=withValues(queued);
      const activity=captureActivity(key(),read(STATE,{}));
      const response=await libraryCall('sync',{changes:sending,knownEntries,knownDocuments,activity:activity.request});
      if(epoch!==generation)return;
      // User edits made during the request stay pending and keep their local values.
      const before=read(STATE,{}),live=localEntries(before);
      // 下面每次用到 pending 内容时都重新取一次，确保拿到请求期间新写入的内容。
      const latestEntries=()=>localEntries(read(STATE,{}));
      const conflicts=new Set(response.conflicts.map(item=>item.kind+':'+item.id));
      let conflictCount=0;
      for(const change of sending){
        const id=change.kind+':'+change.id;
        if(conflicts.has(id)){
          // An edit made during a conflicting request is still based on the old
          // version. Preserve that latest draft (with its full content) instead of
          // rebasing it silently.
          backupConflict(withValues([pending[id]||change])[0]||change);conflictCount++;delete pending[id];
        }else if(pending[id]&&change.print&&pending[id].print===change.print) delete pending[id];
      }
      const rows=response.entries.filter(row=>!pending[row.kind+':'+row.entry_id]);
      const next=applyEntries(before,rows,stampPageUrls(response.documents));
      if(response.counters)applyActivity(activity,response.counters,before,next);
      for(const change of Object.values(pending))if(change.deleted){
        if(change.kind==='doc'){next.docs=next.docs.filter(doc=>String(doc.id)!==change.id);next.deletedDocs=next.deletedDocs.filter(doc=>String(doc.id)!==change.id);}
        if(change.kind==='card')next.cards=next.cards.filter(card=>String(card.id)!==change.id);
      }
      for(const change of Object.values(pending)){
        // 必须用「此刻最新」的本地内容，不能用请求开始时的快照：
        // 查词结果、笔记等如果是在这次请求期间写入的，用旧快照会把它们冲掉
        // （表现就是卡片一会儿有释义、一会儿又回到「正在查询」）。
        const entry=live.get(change.kind+':'+change.id);
        if(change.kind==='doc'){
          const canonical=[...(next.docs||[]),...(next.deletedDocs||[])].find(doc=>String(doc.id)===change.id);
          next.docs=next.docs.filter(doc=>String(doc.id)!==change.id);next.deletedDocs=next.deletedDocs.filter(doc=>String(doc.id)!==change.id);
          if(!change.deleted&&entry){
            const full={...([...(before.docs||[]),...(before.deletedDocs||[])].find(doc=>String(doc.id)===change.id)||entry.value)};
            if(full.cloudSessionId&&canonical)for(const name of ['sourcePages','processingState','processingError','completed','cloudVersion','originalSources'])if(name in canonical)full[name]=canonical[name];
            (full.deletedAt?next.deletedDocs:next.docs).push(full);
          }
        }else if(change.kind==='card'){
          next.cards=next.cards.filter(card=>String(card.id)!==change.id);if(!change.deleted&&entry)next.cards.push(entry.value);
        }else if(change.kind==='preferences'&&entry)next.settings=entry.value.settings;
      }
      applying=true;write(STATE,next);applying=false;
      for(const row of response.entries){
        const id=row.kind+':'+row.entry_id;
        metadata[id]={kind:row.kind,id:row.entry_id,revision:row.revision,fingerprint:row.deleted?'deleted':fingerprint({value:row.value})};
        if(pending[id]) pending[id].revision=row.revision;
      }
      knownEntries={...(knownEntries||{})};
      for(const row of response.entries)knownEntries[row.kind+':'+row.entry_id]=row.revision;
      for(const doc of response.documents||[])if(doc.cloudVersion)knownDocuments[doc.id]=doc.cloudVersion;
      // Generated cloud documents must join the revisioned library on the next tick.
      safeWrite(META,metadata);safeWrite('scribe-sync-pending',pending);
      const snapshot=state=>JSON.stringify([...localEntries(state)].map(([id,entry])=>[id,fingerprint(entry)]));
      const changed=snapshot(before)!==snapshot(next);
      if(changed){refreshButton.hidden=false;window.dispatchEvent(new Event('scribe-cloud-updated'));}
      if(response.documents?.length)window.dispatchEvent(new Event('scribe-cloud-pages-updated'));
      say(conflictCount?'同步完成；冲突副本已保留，可导出核对':Object.keys(pending).length?'正在同步剩余内容…':'已同步到云端');
      succeeded=true;
      return response;
    }catch(error){
      // 没有内测码时不再反复重试，也不再自动新建书库，交给内测卡片引导用户输入。
      if(error&&error.code==='BETA_REQUIRED'){betaBlocked=true;say('内测码未填写 · 云端同步已暂停');return;}
      say('暂未同步：'+error.message);throw error;
    }
    finally{busy=false;if(succeeded && (dirty || Object.keys(pending).length))setTimeout(()=>sync().catch(()=>{}),2000);}
  }
  // 从备份文件恢复：把另一个项目（或旧版页面）导出的学习数据合并回当前书库。
  // 只补回本机缺失的文献与学习卡，同 id 条目保留当前版本；随后由同步推到云端。
  // 云端未就绪（没填内测码）时先落在本机，接入书库后会自动同步上去。
  async function restoreBackup(payload){
    const {state:next,added,skipped}=mergeBackup(read(STATE,{}),readBackupPayload(cloud.provider==='sites'?portableBackup(payload):payload));
    applying=true;write(STATE,next);applying=false;
    collect();
    try{await sync();}catch{/* 云端暂时不可用：数据已在本机，稍后重试 */ }
    return {added,skipped};
  }
  async function createSession(body={}){
    const result=await cloud.callFunction('scribe-mobile-upload',{action:'create',libraryKey:await ensureLibrary(),...body});
    return result;
  }
  async function upload(token,file,order,onProgress,options){
    return uploadCloudFile(cloud.callFunction,token,file,order,onProgress,options);
  }
  function missingImagePages(pages){
    return (pages||[]).filter(page=>page.sourceFileId&&String(page.type).startsWith('image/')&&
      (!page.ocrStage||page.ocrStage==='transcribe')&&!String(page.text||'').trim()&&!page.paragraphs?.some(item=>item?.text));
  }
  async function awaitBatch(token,onProgress,{sessionId,retryFailed=false}={}){
    const sites=cloud.provider==='sites';
    const statusRequest=()=>cloud.callFunction('scribe-mobile-upload',sites&&sessionId?
      {action:'statusById',sessionId,summary:true}:{action:'status',token});
    let recovered=false,retryErrors=retryFailed,localProgress,assisted=false,watch;
    try{
      for(;;){
        const status=await retry(statusRequest);
        sessionId ||= status.id;
        providerUnavailable=Boolean(status.aiBlocked);
        onProgress?.({...status,localProgress});
        if(status.aiBlocked)throw new Error(status.aiBlocked.message);
        if(!status.completed){await pause(2500);continue;}
        if(sites){
          if(!watch){
            watch=processingSessions.get(sessionId)||{process:true,watchers:0};
            watch.watchers++;
            processingSessions.set(sessionId,watch);
          }
          watch.process=status.ocrStatus==='processing'&&!status.bilingualReady;
          if(watch.process){
            if(Number.isInteger(status.parallelism)&&status.parallelism>=1&&status.parallelism<=MAX_AI_LANES){
              parallelism=processingSessions.size===1?status.parallelism:Math.max(parallelism,status.parallelism);
            }
            if(status.retryAfterMs)nextProbeAt=Math.max(nextProbeAt,Date.now()+status.retryAfterMs);
            processNext();
          }
          if(!assisted&&watch.process){
            assisted=true;
            assistDrafts(sessionId,status.totalPages);
          }
        }
        if(sites&&retryErrors&&status.ocrStatus==='partial'){
          retryErrors=false;
          await cloud.callFunction('scribe-queue',{action:'retryBook',sessionId});
          continue;
        }
        if(sites&&!recovered&&(status.ocrStatus==='partial'||status.stalled&&status.retryAfterMs>0)){
          recovered=true;
          await sync();
          const book=(read(STATE,{}).docs||[]).find(doc=>doc.cloudSessionId===sessionId);
          const pages=missingImagePages(book?.sourcePages).filter(page=>page.ocrStatus==='error'||status.stalled);
          if(pages.length){
            const restore=recoverText(sessionId,pages,progress=>{localProgress=progress;});
            if(status.ocrStatus==='partial'){
              try{if((await restore).saved)continue;}catch(error){onProgress?.({...status,localError:error.message});}
            }else{
              restore.catch(()=>{}).finally(()=>{localProgress=undefined;});
            }
          }
        }
        if(sites?status.bilingualReady:status.ocrStatus==='complete'){await sync();return status;}
        if(status.ocrStatus==='partial'){
          await sync();
          if(sites&&textRecovery?.sessionId===sessionId){await textRecovery.promise.catch(()=>{});continue;}
          const first=status.firstError??status.files?.find(file=>file.ocrStatus==='error'),stage=first?.ocrStage==='translate'?'翻译':['layout','review','layout-format'].includes(first?.ocrStage)?'原图审校':'文字识别';
          throw new Error(first?'整本双语导入尚未完成。第 '+(first.order+1)+' 页'+stage+'遇到问题'+(first.ocrError?'：'+first.ocrError:'。'):'整本双语导入尚未完成。可从书库重试。');
        }
        await pause(2500);
      }
    }finally{
      if(watch&&--watch.watchers===0)processingSessions.delete(sessionId);
    }
  }
  async function recoverText(sessionId,pages,onProgress){
    if(textRecovery){
      if(textRecovery.sessionId===sessionId)return textRecovery.promise;
      throw new Error('正在识别另一本文献，完成后可再试。');
    }
    if(!pages.length)return {total:0,processed:0,saved:0,failed:0,skipped:0};
    let synced=0;
    const promise=import('./local-ocr.js').then(({restoreMissingText})=>restoreMissingText(cloud,sessionId,pages,progress=>{
      onProgress?.(progress);
      if(progress.saved&&(synced===0||progress.saved>=synced+4)){synced=progress.saved;sync().catch(()=>{});}
    }));
    textRecovery={sessionId,promise};
    try{return await promise;}
    finally{
      textRecovery=undefined;
      await sync().catch(()=>{});
    }
  }
  // 存储被写满时给用户一条明确的出路：清掉可重建的本机缓存（词库缓存、冲突副本、
  // 上一工作区备份、待发镜像），再重新同步。云端与 STATE 里的学习数据都不动。
  function clearLocalCaches(){
    for(const name of ['scribe-word-cache-v1','scribe-sync-conflicts','scribe-last-workspace','scribe-sync-pending']) localStorage.removeItem(name);
    pending={};metadata={};
    return true;
  }
  function mountStorageBanner(){
    if(!document.body)return;
    let bar=document.getElementById('scribeStorageBar');
    if(!bar){
      bar=document.createElement('div');
      bar.id='scribeStorageBar';
      bar.style.cssText='position:fixed;left:50%;bottom:18px;transform:translateX(-50%);z-index:120;display:none;align-items:center;gap:12px;max-width:min(680px,92vw);padding:12px 14px;border:1px solid #e6cfae;border-radius:11px;background:#fff8ec;color:#7a5a28;font-size:13px;box-shadow:0 12px 32px #17243e22';
      bar.innerHTML='<b>本机存储写入失败</b><span id="scribeStorageText" style="flex:1"></span><button class="button secondary small" type="button" id="scribeStorageFix">清理本机缓存</button>';
      document.body.appendChild(bar);
      bar.querySelector('#scribeStorageFix').onclick=()=>{clearLocalCaches();bar.style.display='none';sync().catch(()=>{});};
    }
    const show=()=>{
      const text=bar.querySelector('#scribeStorageText');
      if(text)text.textContent=storagePressure?('（'+storagePressure+'）— 云端数据不受影响，可清理本机缓存后重试。'):'云端数据不受影响，可清理本机缓存后重试。';
      bar.style.display='flex';
    };
    window.addEventListener('scribe-storage-pressure',show);
  }
  // 告诉用户数据实际存在哪：大容量本机数据库（IndexedDB）+ 云端书库主副本。
  function describeStorage(panel){
    const vault=window.__scribeVault;if(!vault)return;
    const line=document.createElement('p');line.className='muted tiny';line.id='localStorageState';panel.insertBefore(line,indicator);
    const mb=bytes=>(bytes/1048576).toFixed(bytes<10485760?1:0)+' MB';
    vault.estimate().then(estimate=>{
      const mode=vault.info.mode==='indexeddb'?'本机大容量数据库':'浏览器小容量存储（约 5 MB，建议换用 Chrome / Safari 最新版）';
      const usage=estimate&&estimate.quota?' · 已用 '+mb(estimate.usage||0)+' / 可用约 '+mb(estimate.quota):'';
      line.textContent='本机数据：'+mode+usage+(vault.info.persisted?' · 已申请持久保存':'')+' · 仅在已连接书库且同步成功后，云端才有对应副本；JSON 导出不包含文件原件。';
    });
  }
  cloud.library={ensureLibrary,createSession,upload,awaitBatch,recoverText,setBookTrash,sync,call:libraryCall,join:joinLibrary,currentKey:key,storageState,clearLocalCaches,restoreBackup};
  window.addEventListener('scribe-reset-workspace',()=>{
    write('scribe-last-workspace',{libraryKey:key(),state:read(STATE,{}),metadata,pending});
    generation++;knownEntries=undefined;knownDocuments={};if(!cloud.account)localStorage.removeItem(KEY);metadata={};pending={};write(META,{});write('scribe-sync-pending',{});
  });
  function mount(){
    const panel=document.createElement('section');panel.className='card setting';panel.id='cloudLibrarySettings';
    panel.innerHTML='<h2>云端书库</h2><p class="muted tiny">书库、学习卡和阅读进度自动同步。另一台设备输入同一同步码即可连接；请妥善保管同步码。</p><p id="cloudSyncState"></p><div style="display:flex;gap:8px;flex-wrap:wrap"><button class="button secondary" id="showLibraryKey">显示同步码</button><button class="button secondary" id="joinLibrary">连接已有书库</button><button class="button secondary" id="syncNow">立即同步</button><button class="button secondary" id="betaGoCode">输入内测码</button><button class="button secondary" id="exportSyncConflicts">导出冲突副本</button><button class="button secondary" id="restoreBackup">从备份文件恢复</button><input id="restoreBackupFile" type="file" accept="application/json,.json" hidden></div><pre id="libraryKeyValue" hidden style="white-space:pre-wrap;overflow-wrap:anywhere;user-select:all"></pre>';
    document.querySelector('#settings .settings-grid')?.prepend(panel);
    if(!panel.isConnected) document.querySelector('#settings')?.append(panel);
    indicator=panel.querySelector('#cloudSyncState');
    refreshButton=document.createElement('button');refreshButton.className='button secondary small';refreshButton.hidden=true;refreshButton.textContent='云端内容已更新 · 刷新显示';
    refreshButton.onclick=()=>location.reload();document.querySelector('.topbar')?.append(refreshButton);
    if(!refreshButton.isConnected) panel.append(refreshButton);
    document.querySelector('#showLibraryKey').onclick=async()=>{try{const value=await ensureLibrary();const output=document.querySelector('#libraryKeyValue');output.textContent=value;output.hidden=!output.hidden;}catch(error){say(error.message);}};
    document.querySelector('#joinLibrary').onclick=async()=>{
      const value=prompt('输入另一台设备“云端书库”中显示的 64 位同步码：');if(!value)return;
      try { await joinLibrary(value); }catch(error){ say(error.message); }
    };
    document.querySelector('#syncNow').onclick=()=>{createRetryAt=0;sync().catch(()=>{});};
    const goCode=document.querySelector('#betaGoCode');
    if(goCode&&(!betaRequired||cloud.account))goCode.remove();
    if(goCode)goCode.onclick=()=>{const input=document.querySelector('#betaInput-settings');const card=document.querySelector('#betaCard-settings');if(card)card.scrollIntoView({behavior:'smooth',block:'center'});if(input)setTimeout(()=>input.focus(),260);};
    const restore=document.createElement('button');restore.className='button secondary';restore.textContent='恢复上一个工作区';
    restore.onclick=async()=>{
      const previous=read('scribe-last-workspace',null);if(!previous){say('没有工作区备份。');return;}
      await sync().catch(()=>{});generation++;
      nativeSet.call(localStorage,KEY,previous.libraryKey);metadata=previous.metadata||{};pending=previous.pending||{};
      write(META,metadata);write('scribe-sync-pending',pending);applying=true;write(STATE,previous.state);applying=false;
      await sync();location.reload();
    };if(!cloud.account)panel.append(restore);
    if(cloud.account){
      panel.querySelector('p').textContent='书库、学习卡和阅读进度绑定当前账号。退出登录后缓存仍保存在本机的独立账号空间；再次登录同一账号可继续学习。';
      panel.querySelector('#showLibraryKey')?.remove();panel.querySelector('#joinLibrary')?.remove();
    }
    document.querySelector('#exportSyncConflicts').onclick=()=>{
      const blob=new Blob([JSON.stringify(read('scribe-sync-conflicts',[]),null,2)],{type:'application/json'});
      const link=document.createElement('a');link.href=URL.createObjectURL(blob);link.download='书库同步冲突副本.json';link.click();URL.revokeObjectURL(link.href);
    };
    // 换过项目、重装过浏览器、或从旧站点搬回来时，用「导出全部数据」下载的 JSON 把学习数据合并回来。
    const backupInput=document.querySelector('#restoreBackupFile');
    document.querySelector('#restoreBackup').onclick=()=>backupInput.click();
    backupInput.onchange=async()=>{
      const file=backupInput.files&&backupInput.files[0];if(!file)return;
      say('正在读取备份：'+file.name);
      try {
        const {added,skipped}=await restoreBackup(JSON.parse(await file.text()));
        const restored=added.docs+added.cards+added.deleted;
        say(summarizeRestore(added,skipped)+(restored?' 正在重新载入…':''));
        if(restored)setTimeout(()=>location.reload(),1200);
      }catch(error){
        say('恢复失败：'+(error&&error.message||'文件无法解析') );
      }finally{backupInput.value='';}
    };
    // 旧版本把整份内容存进待发镜像；带上“内容已改”的判断只需短指纹，
    // 读到旧格式就丢掉，collect() 会立刻按当前状态重建（内容来自 STATE，不丢东西）。
    mountStorageBanner();
    describeStorage(panel);
    pending=Object.fromEntries(Object.entries(read('scribe-sync-pending',{})).filter(([,change])=>change&&change.print));
    safeWrite('scribe-sync-pending',pending);
    ensureLibrary().then(async()=>{
      for(const item of read('scribe-cloud-links',[])) try{await libraryCall('attach',{token:item.token});}catch{}
      await sync();
    }).catch(error=>say(error&&error.code==='BETA_REQUIRED'?'内测码未填写 · 云端同步已暂停':'云端书库未就绪：'+error.message));
    setInterval(()=>sync().catch(()=>{}),15000);
    window.addEventListener('online',()=>sync().catch(()=>{}));
    window.addEventListener('pagehide',collect);
  }
  if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',mount);else mount();
}
