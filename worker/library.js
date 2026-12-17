import {queueLegacyTranslations} from './ai.js';
import {id,now,query,first,rows,run,fail,readObject,writeObject,pageTitle,capability} from './common.js';

export async function entryValue(env,row){return {...row,value:await readObject(env,row.value_path),deleted:Boolean(row.deleted)};}
export async function writeEntry(env,library,change,{bookAction}={}){
  if(!['doc','card','preferences'].includes(change.kind)||typeof change.id!=='string'||!change.id||change.id.length>160||!Number.isSafeInteger(change.revision)||change.revision<0)fail('同步记录格式错误。');
  if(change.value!==null&&(typeof change.value!=='object'||Array.isArray(change.value)))fail('同步内容格式错误。');
  const native=change.kind==='doc'&&change.id.startsWith('cloud-')?
    await first(env,'SELECT id,deleted_at FROM upload_sessions WHERE id=? AND library_id=?',change.id.slice(6),library):null;
  const stamp=now();
  const deletion=bookAction==='trash'?native?.deleted_at||stamp:bookAction==='restore'?null:native?.deleted_at;
  let value=change.value;
  if(native&&value){
    // Syncing a stale reading position must not undo a confirmed trash/restore action.
    value={...value};
    for(const field of ['sourcePages','processingState','processingError','completed','cloudVersion','originalSources','deletedAt','deletedIndex'])delete value[field];
    if(deletion)value.deletedAt=deletion;
  }
  const getEntry=()=>first(env,'SELECT * FROM library_entries WHERE library_id=? AND kind=? AND entry_id=?',library,change.kind,change.id);
  if(native&&change.deleted&&!native.deleted_at){
    const current=await getEntry();
    return {accepted:false,entry:current?await entryValue(env,current):null};
  }
  const path=change.deleted?null:`entries/${library}/${id()}.json`;
  if(path)await writeObject(env,path,value);
  const save=change.revision===0?
    query(env,`INSERT INTO library_entries(library_id,kind,entry_id,value_path,revision,deleted,updated_at)
      VALUES(?,?,?,?,1,?,?) ON CONFLICT(library_id,kind,entry_id) DO NOTHING`,library,change.kind,change.id,path,change.deleted?1:0,stamp):
    query(env,`UPDATE library_entries SET value_path=?,revision=revision+1,deleted=?,updated_at=?
      WHERE library_id=? AND kind=? AND entry_id=? AND revision=?`,path,change.deleted?1:0,stamp,library,change.kind,change.id,change.revision);
  let result;
  if(bookAction&&native){
    [result]=await env.DB.batch([save,query(env,`UPDATE upload_sessions SET deleted_at=?,updated_at=?
      WHERE id=? AND library_id=? AND EXISTS(SELECT 1 FROM library_entries WHERE library_id=? AND kind='doc' AND entry_id=? AND value_path=?)`,
      deletion,stamp,native.id,library,library,change.id,path)]);
  }else result=await save.run();
  const current=await getEntry();
  if(!result.meta.changes&&path)await env.BUCKET.delete(path);
  return {accepted:result.meta.changes>0,entry:current?await entryValue(env,current):null};
}

async function counters(env,library,a){
  if(!/^[0-9a-f-]{36}$/i.test(a.deviceId)||![a.initialMinutes,a.initialReviewed,a.minutes,a.reviewed].every(n=>Number.isFinite(n)&&n>=0&&n<1e10)||!Number.isSafeInteger(a.initialReviewed)||!Number.isSafeInteger(a.reviewed))fail('学习统计格式错误。');
  // One D1 transaction serializes baseline seeding and per-device monotonic updates.
  await env.DB.batch([
    query(env,`UPDATE libraries SET minutes_baseline=MAX(minutes_baseline,?-COALESCE((SELECT SUM(minutes) FROM study_counters WHERE library_id=?),0)),reviewed_baseline=MAX(reviewed_baseline,?-COALESCE((SELECT SUM(reviewed) FROM study_counters WHERE library_id=?),0)) WHERE id=? AND NOT EXISTS(SELECT 1 FROM study_counters WHERE library_id=? AND device_id=?)`,a.initialMinutes,library,a.initialReviewed,library,library,library,a.deviceId),
    query(env,`INSERT INTO study_counters(library_id,device_id,initial_minutes,initial_reviewed,minutes,reviewed) VALUES(?,?,?,?,?,?) ON CONFLICT(library_id,device_id) DO UPDATE SET minutes=MAX(minutes,excluded.minutes),reviewed=MAX(reviewed,excluded.reviewed)`,library,a.deviceId,a.initialMinutes,a.initialReviewed,a.minutes,a.reviewed)
  ]);
  return first(env,`SELECT minutes_baseline+COALESCE((SELECT SUM(minutes) FROM study_counters WHERE library_id=?),0) AS minutes,reviewed_baseline+COALESCE((SELECT SUM(reviewed) FROM study_counters WHERE library_id=?),0) AS reviewed FROM libraries WHERE id=?`,library,library,library);
}

function documentSummary(s){
  return {id:'cloud-'+s.id,cloudSessionId:s.id,title:pageTitle(s.title,s.file_count),author:'云端导入',category:'云端文献',status:'reading',progress:0,pages:s.file_count,time:'0 h',color:'new',cloudVersion:s.updated_at,
    processingState:s.ocr_status==='complete'?'ready':s.ocr_status==='partial'?'partial':'processing',processingError:s.ocr_status==='partial'?'部分页面未完成识别、审校或翻译。可从已保存的进度重试。':'',sourcePages:[],completed:0,pagesCursor:0};
}
export async function documents(env,library,known={}){
  const sessions=await rows(env,'SELECT * FROM upload_sessions WHERE library_id=? AND completed_at IS NOT NULL AND deleted_at IS NULL ORDER BY created_at DESC,id',library);
  return sessions.filter(s=>known['cloud-'+s.id]!==s.updated_at).map(documentSummary);
}
export async function signedFile(env,file,account,origin){return `${origin}/api/files/${file.id}?c=${await capability(env,{purpose:'read',file:file.id,library:account.library_id,version:account.credential_version,exp:Date.now()+3600*1000})}`;}
export async function documentPages(env,account,sessionId,cursor,origin){
  const session=await first(env,'SELECT * FROM upload_sessions WHERE id=? AND library_id=? AND deleted_at IS NULL',sessionId,account.library_id);if(!session)fail('未找到这本文献。',404);
  const page=Number(cursor)||0;if(!Number.isSafeInteger(page)||page<0)fail('页码错误。');
  const files=await rows(env,"SELECT * FROM upload_files WHERE session_id=? AND role='page' AND uploaded_at IS NOT NULL ORDER BY queue_order LIMIT 20 OFFSET ?",sessionId,page);
  const sourcePages=await Promise.all(files.map(async file=>{
    const result=await readObject(env,file.result_path,{text:'',paragraphs:[]});
    return {id:'cloud-'+file.id,order:file.queue_order+1,name:file.name,type:file.mime,url:await signedFile(env,file,account,origin),text:result.paragraphs?.length?'':result.text||'',paragraphs:result.paragraphs||[],ocrStatus:file.ocr_status,ocrStage:file.ocr_stage,blank:result.blank===true,layoutVersion:result.layoutVersion||0,layoutFallback:result.layoutFallback===true,textSource:result.source||'',error:file.ocr_error,sourceFileId:file.id,pageIndex:file.queue_order,cloud:true};
  }));
  const originals=page===0?await rows(env,"SELECT source_info FROM upload_files WHERE session_id=? AND role='original' ORDER BY queue_order",sessionId):[];
  const info=originals.map(row=>JSON.parse(row.source_info));
  return {sourcePages,nextCursor:page+files.length<session.file_count?page+files.length:null,originalSources:info.filter(row=>row.part===0).map(row=>({id:row.sourceId,name:row.originalName,size:row.originalSize,parts:row.parts})),
    completed:(await first(env,"SELECT COUNT(*) AS total FROM upload_files WHERE session_id=? AND role='page' AND ocr_status='complete' AND ocr_stage='bilingual'",sessionId)).total,version:session.updated_at};
}
export async function libraryAction(env,account,body){
  const library=account.library_id;
  if(body.action==='create')fail('本站不开放注册，请由管理员创建账号。',403);
  if(body.action==='validate')return {libraryId:library};
  if(body.action==='capabilities')return {uploadVersion:3,maxPages:2000,maxObjectBytes:100*1024**2,maxBatchBytes:5*1024**3,storage:'sites-r2',database:'sites-d1'};
  if(body.action==='sessions')return {sessions:await rows(env,'SELECT id,token,created_at,completed_at,ocr_status,file_count FROM upload_sessions WHERE library_id=? AND deleted_at IS NULL ORDER BY created_at DESC',library)};
  if(['trash','restore'].includes(body.action)){
    const sessionId=String(body.sessionId||''),entryId='cloud-'+sessionId;
    for(let attempt=0;attempt<3;attempt++){
      const session=await first(env,'SELECT * FROM upload_sessions WHERE id=? AND library_id=? AND completed_at IS NOT NULL',sessionId,library);
      const existing=await first(env,"SELECT * FROM library_entries WHERE library_id=? AND kind='doc' AND entry_id=?",library,entryId);
      if(!session||existing?.deleted)fail('未找到可操作的文献。',404);
      const value=existing?await readObject(env,existing.value_path):null;
      const result=await writeEntry(env,library,{kind:'doc',id:entryId,revision:existing?.revision||0,value:value||documentSummary(session),deleted:false},{bookAction:body.action});
      if(result.accepted&&Boolean(result.entry?.value?.deletedAt)===(body.action==='trash'))return result;
    }
    fail('书库正在同步，请再试一次。',409);
  }
  if(body.action!=='sync')fail('不支持的书库操作。');
  const changes=Array.isArray(body.changes)?body.changes:[];if(changes.length>100)fail('单次最多同步 100 项。',413);
  await queueLegacyTranslations(env,library);
  const conflicts=[];
  for(const change of changes){const result=await writeEntry(env,library,change);if(!result.accepted)conflicts.push({kind:change.kind,id:change.id,entry:result.entry});}
  // Page through entry values to stay below the Workers subrequest limit and bounded
  // response sizes. The client collects all cursors before applying the sync snapshot.
  const versions=await rows(env,'SELECT * FROM library_entries WHERE library_id=? ORDER BY kind,entry_id',library);
  const pending=versions.filter(row=>body.knownEntries?.[row.kind+':'+row.entry_id]!==row.revision);
  const firstPage=pending.slice(0,30),entries=await Promise.all(firstPage.map(row=>entryValue(env,row))),last=firstPage.at(-1);
  return {libraryId:library,entries,entryCursor:pending.length>30?[last.kind,last.entry_id]:null,documents:await documents(env,library,body.knownDocuments||{}),conflicts,counters:body.activity?await counters(env,library,body.activity):undefined};
}
export async function moreEntries(env,account,body){
  const cursor=body.cursor;if(!Array.isArray(cursor)||cursor.length!==2||!cursor.every(v=>typeof v==='string'))fail('分页位置错误。');
  const versions=await rows(env,'SELECT * FROM library_entries WHERE library_id=? ORDER BY kind,entry_id',account.library_id);
  const pending=versions.filter(row=>(row.kind>cursor[0]||row.kind===cursor[0]&&row.entry_id>cursor[1])&&body.knownEntries?.[row.kind+':'+row.entry_id]!==row.revision);
  const page=pending.slice(0,30),last=page.at(-1);return {entries:await Promise.all(page.map(row=>entryValue(env,row))),nextCursor:pending.length>30?[last.kind,last.entry_id]:null};
}
