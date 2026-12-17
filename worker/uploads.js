import {MAX_AI_LANES,plannedLanes,lanesAfterCooldown} from '../src/queue-parallelism.js';
import {providerBlock} from './ai-availability.js';
import {readAISettings} from './ai-settings.js';
import {BILINGUAL_STAGE,requeueLegacyReview,updateSessionState} from './ai.js';
import {id,now,randomToken,hash,query,first,rows,run,fail,readObject,writeObject,capability,verifyCapability,bytesLimited,json,pageTitle} from './common.js';
import {currentAccount} from './accounts.js';
import {signedFile,writeEntry} from './library.js';
const PART=8*1024**2,MAX_FILE=100*1024**2,MAX_PAGES=2000;
const ext=name=>String(name).toLowerCase().match(/\.[a-z0-9]+$/)?.[0]||'';
const safeMime=name=>({'.pdf':'application/pdf','.docx':'application/vnd.openxmlformats-officedocument.wordprocessingml.document','.jpg':'image/jpeg','.jpeg':'image/jpeg','.png':'image/png','.txt':'text/plain; charset=utf-8'}[ext(name)]||'application/octet-stream');
function validFile(file){if(!file||typeof file.name!=='string'||file.name.length>160||/[\\/:*?"<>|\x00-\x1f]/.test(file.name)||!['.pdf','.docx','.jpg','.jpeg','.png','.txt'].includes(ext(file.name)))fail('文件名或格式不支持，请使用 PDF、DOCX、JPG、PNG 或 TXT。');if(!Number.isSafeInteger(file.size)||file.size<=0||file.size>MAX_FILE)fail('单个传输对象须在 1 字节至 100 MiB 之间。',413);}
export function validateManifest(manifest){
  if(!manifest||!Array.isArray(manifest.files)||!Array.isArray(manifest.originals)||!manifest.files.length||manifest.files.length>MAX_PAGES||manifest.originals.length>MAX_PAGES)fail('单批支持 1–2000 页。');
  let total=0;const clients=new Set(),sources=new Map();
  for(const f of manifest.files){validFile(f);if(!/^[a-f0-9-]{36}$/i.test(f.clientId)||clients.has(f.clientId))fail('页面身份标识无效或重复。');clients.add(f.clientId);total+=f.size;}
  for(const f of manifest.originals){validFile(f);total+=f.size;if(!/^[a-f0-9-]{36}$/i.test(f.sourceId)||!Number.isSafeInteger(f.originalSize)||f.originalSize<=0||!Number.isSafeInteger(f.part)||!Number.isSafeInteger(f.parts)||f.part<0||f.part>=f.parts||f.parts>MAX_PAGES||typeof f.originalName!=='string'||f.originalName.length>160)fail('原始文件分片信息无效。');const source=sources.get(f.sourceId)||{size:0,parts:new Set(),count:f.parts,total:f.originalSize};if(source.count!==f.parts||source.total!==f.originalSize||source.parts.has(f.part))fail('原始文件分片重复或不一致。');source.size+=f.size;source.parts.add(f.part);sources.set(f.sourceId,source);}
  if(total>5*1024**3)fail('单批原件和阅读页面合计不能超过 5 GiB。',413);
  for(const source of sources.values())if(source.size!==source.total||source.parts.size!==source.count)fail('原始文件分片不完整。');return manifest;
}
export async function tokenSession(env,token){
  if(typeof token!=='string'||token.length>100)fail('上传通道已失效。',410);
  const session=await first(env,`SELECT s.*,a.disabled,a.credential_version FROM upload_sessions s JOIN accounts a ON a.library_id=s.library_id WHERE s.token=?`,token);
  if(!session||session.deleted_at||session.disabled||session.account_version!==session.credential_version||Date.parse(session.expires_at)<=Date.now())fail('上传通道已过期或被管理员停用，请重新生成二维码。',410);return session;
}
const info=f=>({id:f.id,order:f.queue_order,name:f.name,size:f.size,mime:f.mime,uploaded:Boolean(f.uploaded_at),ocrStatus:f.ocr_status,ocrStage:f.ocr_stage,ocrError:f.ocr_error||'',pageCount:1});
export async function reserveFile(env,session,body){
  if(session.completed_at)fail('该批次已提交，不能再上传。',410);
  if(!session.manifest_hash)fail('请先确认完整上传清单与页序。',409);
  const manifest=await readObject(env,`manifests/${session.id}/${session.manifest_hash}.json`);
  const role=body.role==='original'?'original':'page',order=Number(body.order),source=(role==='page'?manifest?.files:manifest?.originals)?.[order];
  if(!Number.isSafeInteger(order)||!source||source.name!==body.name||source.size!==body.size||(role==='page'&&source.clientId!==body.clientId))fail('文件与已锁定的上传清单不一致。',409);
  const fileId=id();
  await run(env,`INSERT INTO upload_files(id,session_id,role,queue_order,client_id,name,size,mime,storage_path,source_info,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(session_id,role,queue_order) DO NOTHING`,fileId,session.id,role,order,source.clientId||null,source.name,source.size,safeMime(source.name),`originals/${session.library_id}/${session.id}/${fileId}${ext(source.name)}`,role==='original'?JSON.stringify(source):null,now());
  return first(env,'SELECT * FROM upload_files WHERE session_id=? AND role=? AND queue_order=?',session.id,role,order);
}
async function touch(env,sessionId){await run(env,'UPDATE upload_sessions SET updated_at=? WHERE id=?',now(),sessionId);}
export async function removeSession(env,account,sessionId){
  const session=await first(env,'SELECT * FROM upload_sessions WHERE id=? AND library_id=?',sessionId,account.library_id);if(!session)fail('未找到文献。',404);
  // Hide and revoke before removing objects. A failed deletion remains retryable.
  await run(env,'UPDATE upload_sessions SET deleted_at=COALESCE(deleted_at,?),updated_at=? WHERE id=?',now(),now(),sessionId);
  const entry=await first(env,"SELECT * FROM library_entries WHERE library_id=? AND kind='doc' AND entry_id=?",account.library_id,'cloud-'+sessionId);
  if(!entry?.deleted)await writeEntry(env,account.library_id,{kind:'doc',id:'cloud-'+sessionId,revision:entry?.revision||0,value:null,deleted:true});
  // Chunked cleanup prevents 2,000 pages from exhausting a single Worker invocation.
  const files=await rows(env,'SELECT * FROM upload_files WHERE session_id=? ORDER BY id LIMIT 25',sessionId);
  for(const file of files){if(file.multipart_id){try{await env.BUCKET.resumeMultipartUpload(file.storage_path,file.multipart_id).abort();}catch{/* Already complete/aborted. */}}await env.BUCKET.delete([file.storage_path,...(file.result_path?[file.result_path]:[])]);await run(env,'DELETE FROM upload_files WHERE id=?',file.id);}
  const remaining=await first(env,'SELECT COUNT(*) AS total FROM upload_files WHERE session_id=?',sessionId);
  if(!remaining.total){if(session.manifest_hash)await env.BUCKET.delete(`manifests/${session.id}/${session.manifest_hash}.json`);await run(env,'DELETE FROM upload_sessions WHERE id=?',sessionId);}
  return {ok:!remaining.total,remaining:remaining.total,removedFiles:files.length};
}
async function batchStatus(env,session,{summary=false}={}){
  const files=await rows(env,"SELECT * FROM upload_files WHERE session_id=? AND role='page' ORDER BY queue_order",session.id);
  const stamp=Date.now();
  const uploaded=files.filter(file=>file.uploaded_at);
  const active=uploaded.filter(file=>file.lease_id&&file.lease_until>stamp);
  const pending=uploaded.filter(file=>['pending','retry','processing'].includes(file.ocr_status));
  const completed=Boolean(session.completed_at);
  const totalPages=session.file_count||session.expected_file_count||files.length;
  const textCount=uploaded.filter(file=>file.result_path&&file.ocr_stage!=='transcribe').length;
  const reviewedCount=uploaded.filter(file=>file.result_path&&['translate',BILINGUAL_STAGE,'complete'].includes(file.ocr_stage)).length;
  const bilingualCount=uploaded.filter(file=>file.ocr_status==='complete'&&file.ocr_stage===BILINGUAL_STAGE&&file.result_path).length;
  const bilingualReady=Boolean(completed&&totalPages>0&&totalPages===bilingualCount);
  const legacy=uploaded.some(file=>file.ocr_status==='complete'&&file.ocr_stage!==BILINGUAL_STAGE);
  const ocrStatus=!completed?session.ocr_status:bilingualReady?'complete':pending.length||legacy?'processing':'partial';
  if(completed&&session.ocr_status!==ocrStatus&&!legacy)await updateSessionState(env,session.id);
  const firstError=uploaded.find(file=>file.ocr_status==='error');
  const wait=completed&&pending.length?await first(env,'SELECT resume_at FROM scribe_ai_queue_control WHERE id=1'):null;
  const retryAfterMs=active.length?0:Math.max(0,(wait?.resume_at||0)-stamp);
  const stalled=uploaded.some(file=>file.ocr_error?.includes('限流')&&file.ocr_stage==='transcribe');
  const settings=bilingualReady?null:await readAISettings(env);
  const aiBlocked=settings?await providerBlock(env,settings.provider):null;
  const lanes=settings?.automatic?plannedLanes(totalPages,MAX_AI_LANES):settings?.parallelism;
  const parallelism=lanes?lanesAfterCooldown(lanes,wait?.resume_at,stamp):undefined;
  return {aiBlocked,id:session.id,expiresAt:session.expires_at,completed,completedAt:session.completed_at,ocrStatus,totalPages,parallelism,
    bilingualCount,bilingualReady,textCount,reviewedCount,activeCount:active.length,fileCount:uploaded.length,
    retryAfterMs,stalled,firstError:firstError?info(firstError):null,
    ...(!summary?{files:files.map(info)}:{})};
}
export async function uploadAction(env,body,origin){
  if(body.action==='create'){
    const account=await currentAccount(env,{libraryKey:body.libraryKey});
    const open=await first(env,'SELECT COUNT(*) AS total FROM upload_sessions WHERE library_id=? AND completed_at IS NULL AND expires_at>? AND deleted_at IS NULL',account.library_id,now());if(open.total>=20)fail('待上传通道过多，请先完成或清理旧通道。',429);
    const sessionId=id(),token=randomToken(),stamp=now(),expiresAt=new Date(Date.now()+24*3600*1000).toISOString();
    const title=String(body.title||'上传文献').replace(/[\x00-\x1f]/g,'').slice(0,120);
    await run(env,'INSERT INTO upload_sessions(id,library_id,account_version,token,expires_at,title,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)',sessionId,account.library_id,account.credential_version,token,expiresAt,title,stamp,stamp);
    return {token,sessionId,expiresAt};
  }
  if(['pages','assistPages','reorder','originals','removeById','statusById','absorbById'].includes(body.action)){
    const account=await currentAccount(env,{libraryKey:body.libraryKey});
    const session=await first(env,'SELECT * FROM upload_sessions WHERE id=? AND library_id=?',String(body.sessionId||''),account.library_id);if(!session||session.deleted_at&&body.action!=='removeById')fail('未找到此文献。',404);
    if(body.action==='statusById'){
      if(session.completed_at&&session.ocr_status==='partial')await requeueLegacyReview(env,account.library_id,session.id);
      return batchStatus(env,session,{summary:body.summary===true});
    }
    if(body.action==='assistPages'){
      if(!session.completed_at||session.ocr_status==='complete')return {files:[]};
      const files=await rows(env,`SELECT id,queue_order FROM upload_files WHERE session_id=? AND role='page'
        AND uploaded_at IS NOT NULL AND mime LIKE 'image/%' AND ocr_status='pending'
        AND ocr_stage='transcribe' AND result_path IS NULL AND lease_id IS NULL ORDER BY queue_order DESC LIMIT 16`,session.id);
      return {files:await Promise.all(files.map(async file=>({sourceFileId:file.id,order:file.queue_order+1,
        url:await signedFile(env,file,account,origin)})))};
    }
    if(body.action==='absorbById')return absorbBatch(env,body,account,session);
    if(body.action==='removeById')return removeSession(env,account,session.id);
    if(body.action==='reorder'){
      const files=await rows(env,"SELECT id FROM upload_files WHERE session_id=? AND role='page' ORDER BY queue_order",session.id),ids=body.order;
      const known=new Set(files.map(f=>f.id));if(!Array.isArray(ids)||ids.length!==files.length||new Set(ids).size!==ids.length||ids.some(f=>!known.has(f)))fail('页面顺序与文献不一致。',409);
      // SQLite uniqueness is immediate. Move all rows out of the positive range first.
      await env.DB.batch([query(env,"UPDATE upload_files SET queue_order=-queue_order-1 WHERE session_id=? AND role='page'",session.id),...ids.map((file,index)=>query(env,'UPDATE upload_files SET queue_order=? WHERE id=? AND session_id=?',index,file,session.id)),query(env,'UPDATE upload_sessions SET updated_at=? WHERE id=?',now(),session.id)]);return {ok:true,pages:ids.length};
    }
    const role=body.action==='originals'?'original':'page';
    const files=await rows(env,`SELECT * FROM upload_files WHERE session_id=? AND role=? AND uploaded_at IS NOT NULL ${body.fileId?'AND id=?':''} ORDER BY queue_order`,session.id,role,...(body.fileId?[String(body.fileId)]:[]));
    if(role==='page')return {files:await Promise.all(files.map(async file=>({...info(file),url:await signedFile(env,file,account,origin)}))),expiresIn:3600};
    return {sources:await Promise.all(files.map(async file=>{const s=JSON.parse(file.source_info);return {sourceId:s.sourceId,name:s.originalName,size:s.originalSize,part:s.part,parts:s.parts,partSize:file.size,url:await signedFile(env,file,account,origin)};}))};
  }
  const session=await tokenSession(env,body.token);
  if(body.action==='prepare'){
    const manifest=validateManifest(body.manifest),fingerprint=await hash(JSON.stringify(manifest));
    if(session.completed_at)fail('此批次已经提交。',409);if(session.manifest_hash&&session.manifest_hash!==fingerprint)fail('页序已锁定，不能替换清单。',409);
    await writeObject(env,`manifests/${session.id}/${fingerprint}.json`,manifest);
    const result=await run(env,'UPDATE upload_sessions SET manifest_hash=?,expected_file_count=?,updated_at=? WHERE id=? AND completed_at IS NULL AND (manifest_hash IS NULL OR manifest_hash=?)',fingerprint,manifest.files.length,now(),session.id,fingerprint);
    if(!result.meta.changes)fail('此批次已被其他设备确认，请刷新。',409);return {ok:true,count:manifest.files.length};
  }
  if(body.action==='sign'){
    const file=await reserveFile(env,session,body);if(file.uploaded_at)return {fileId:file.id,alreadyUploaded:true};
    const token=await capability(env,{purpose:'upload',file:file.id,library:session.library_id,version:session.account_version,exp:Date.now()+3600*1000});
    return {fileId:file.id,protocol:'scribe-r2-multipart-v1',uploadUrl:`${origin}/api/uploads/${file.id}?c=${token}`,partBytes:PART};
  }
  if(body.action==='register'){
    const file=await first(env,'SELECT * FROM upload_files WHERE id=? AND session_id=?',String(body.fileId||''),session.id);if(!file)fail('未找到文件。',404);
    const object=await env.BUCKET.head(file.storage_path);if(!object||object.size!==file.size)fail('原件尚未完整送达，请重试。',409);
    const lines=body.textLayer;
    if(!file.uploaded_at&&file.role==='page'&&file.mime.startsWith('image/')&&Array.isArray(lines)&&lines.length&&lines.length<=500&&
       lines.every(line=>typeof line==='string')&&lines.join(' ').length<=50000&&/[a-z]{2}/i.test(lines.join(' '))){
      const paragraphs=lines.map(line=>({text:line.trim(),translation:''})).filter(block=>block.text);
      const path='results/'+session.library_id+'/'+file.id+'/'+id()+'.json';
      await writeObject(env,path,{text:paragraphs.map(p=>p.text).join('\n\n'),paragraphs,source:'pdf-text'});
      const saved=await run(env,"UPDATE upload_files SET uploaded_at=?,result_path=?,ocr_stage='review' WHERE id=? AND uploaded_at IS NULL AND result_path IS NULL",now(),path,file.id);
      if(!saved.meta.changes)await env.BUCKET.delete(path);
    }
    await run(env,'UPDATE upload_files SET uploaded_at=COALESCE(uploaded_at,?) WHERE id=?',now(),file.id);return {ok:true,fileId:file.id};
  }
  if(body.action==='complete'){
    if(session.completed_at)return {ok:true,fileCount:session.file_count,queued:true};
    const manifest=await readObject(env,`manifests/${session.id}/${session.manifest_hash}.json`);if(!manifest)fail('缺少已确认的上传清单。',409);
    // Finalization and reservations serialize in one D1 statement. The immutable
    // manifest means late sign requests cannot add or replace an unlisted page.
    const result=await run(env,`UPDATE upload_sessions SET file_count=expected_file_count,completed_at=?,ocr_status='processing',updated_at=? WHERE id=? AND completed_at IS NULL AND
      (SELECT COUNT(*) FROM upload_files WHERE session_id=? AND role='page' AND uploaded_at IS NOT NULL)=expected_file_count AND
      (SELECT COUNT(*) FROM upload_files WHERE session_id=? AND role='original' AND uploaded_at IS NOT NULL)=?`,now(),now(),session.id,session.id,session.id,manifest.originals.length);
    if(!result.meta.changes)fail('还有文件未完整送达，不能开始处理。',409);return {ok:true,fileCount:manifest.files.length,queued:true,expiresAt:session.expires_at};
  }
  if(body.action==='status')return batchStatus(env,session);
  if(body.action==='downloads'||body.action==='pageUrl'){
    const account={library_id:session.library_id,credential_version:session.account_version};
    const files=await rows(env,`SELECT * FROM upload_files WHERE session_id=? AND role='page' AND uploaded_at IS NOT NULL ${body.fileId?'AND id=?':''} ORDER BY queue_order`,session.id,...(body.fileId?[String(body.fileId)]:[]));return {files:await Promise.all(files.map(async f=>({...info(f),url:await signedFile(env,f,account,origin)})))};
  }
  if(body.action==='results'){
    const cursor=Number(body.cursor)||0;const files=await rows(env,"SELECT * FROM upload_files WHERE session_id=? AND role='page' ORDER BY queue_order LIMIT 20 OFFSET ?",session.id,cursor);
    return {files:await Promise.all(files.map(async file=>({...info(file),...(await readObject(env,file.result_path,{text:'',paragraphs:[]}))}))),nextCursor:cursor+files.length<session.file_count?cursor+files.length:null};
  }
  if(body.action==='remove'){
    // A phone capability cannot destroy a completed reading library.
    const account=await currentAccount(env,{libraryKey:body.libraryKey});if(account.library_id!==session.library_id)fail('无权删除此文献。',403);return removeSession(env,account,session.id);
  }
  if(body.action==='absorb')return absorbBatch(env,body,await currentAccount(env,{libraryKey:body.libraryKey}),session);
  fail('不支持的上传操作。');
}

async function absorbBatch(env,body,account,session){
    if(account.library_id!==session.library_id||!session.completed_at)fail('此批次不能合并。',403);
    if(!(await batchStatus(env,session)).bilingualReady)fail('整批双语处理完成后才可追加。',409);
    const target=await first(env,'SELECT * FROM upload_sessions WHERE id=? AND library_id=? AND completed_at IS NOT NULL AND deleted_at IS NULL',String(body.into||''),account.library_id);if(!target||target.id===session.id)fail('目标文献无效。');
    const added=session.file_count,total=target.file_count+added;if(total>MAX_PAGES)fail('合并后不能超过 2000 页。');
    const assetBase=(await first(env,"SELECT COALESCE(MAX(queue_order)+1,0) AS total FROM upload_files WHERE session_id=? AND role='original'",target.id)).total;
    const stamp=now();await env.DB.batch([
      query(env,"UPDATE upload_files SET session_id=?,queue_order=queue_order+? WHERE session_id=? AND role='page'",target.id,target.file_count,session.id),
      query(env,"UPDATE upload_files SET session_id=?,queue_order=queue_order+? WHERE session_id=? AND role='original'",target.id,assetBase,session.id),
      query(env,"UPDATE upload_sessions SET file_count=?,expected_file_count=?,title=?,ocr_status='processing',updated_at=? WHERE id=?",total,total,pageTitle(target.title,total),stamp,target.id),
      query(env,"INSERT INTO library_entries(library_id,kind,entry_id,value_path,revision,deleted,updated_at) VALUES(?,'doc',?,NULL,1,1,?) ON CONFLICT(library_id,kind,entry_id) DO UPDATE SET deleted=1,value_path=NULL,revision=revision+1,updated_at=excluded.updated_at",account.library_id,'cloud-'+session.id,stamp),
      query(env,'DELETE FROM upload_sessions WHERE id=?',session.id)
    ]);
    await updateSessionState(env,target.id);
    return {ok:true,into:target.id,pages:total,added};
}

export async function transferRequest(request,env,fileId,url){
  const cap=await verifyCapability(env,url.searchParams.get('c'),'upload');if(cap.file!==fileId)fail('无权上传此文件。',403);
  const file=await first(env,`SELECT f.*,s.completed_at,s.expires_at,s.deleted_at FROM upload_files f JOIN upload_sessions s ON s.id=f.session_id WHERE f.id=? AND s.library_id=?`,fileId,cap.library);
  if(!file||file.deleted_at||Date.parse(file.expires_at)<=Date.now())fail('上传窗口已结束。',410);
  const existing=await env.BUCKET.head(file.storage_path);
  if(existing?.size===file.size)return json({complete:true,parts:[]});
  if(file.completed_at||file.uploaded_at)fail('此文件已提交，不能覆盖原件。',409);
  if(request.method==='GET')return json({complete:false,parts:await rows(env,'SELECT part_number AS number,size,digest FROM upload_parts WHERE file_id=? ORDER BY part_number',file.id)});
  if(request.method==='POST'&&url.searchParams.get('action')==='start'){
    let uploadId=file.multipart_id;
    if(!uploadId){const created=await env.BUCKET.createMultipartUpload(file.storage_path,{httpMetadata:{contentType:file.mime},customMetadata:{fileId:file.id}});const updated=await run(env,'UPDATE upload_files SET multipart_id=? WHERE id=? AND multipart_id IS NULL',created.uploadId,file.id);if(!updated.meta.changes){await created.abort();uploadId=(await first(env,'SELECT multipart_id FROM upload_files WHERE id=?',file.id)).multipart_id;}else uploadId=created.uploadId;}
    return json({uploadId,partBytes:PART});
  }
  if(!file.multipart_id)fail('请先建立分片上传。',409);
  const multipart=env.BUCKET.resumeMultipartUpload(file.storage_path,file.multipart_id);
  if(request.method==='PUT'){
    const part=Number(url.searchParams.get('part')),total=Math.ceil(file.size/PART);if(!Number.isSafeInteger(part)||part<1||part>total)fail('分片编号错误。');
    const expected=Math.min(PART,file.size-(part-1)*PART),bytes=await bytesLimited(request,expected);if(bytes.length!==expected)fail('分片未完整送达，请重试。',409);
    const digest=await hash(bytes),claimed=request.headers.get('x-content-sha256');if(claimed&&claimed!==digest)fail('分片校验失败，请重试。',409);
    const previous=await first(env,'SELECT * FROM upload_parts WHERE file_id=? AND part_number=?',file.id,part);if(previous&&previous.digest!==digest)fail('不能用另一份文件替换已暂存的分片。',409);if(previous)return json({number:part,etag:previous.etag});
    const stored=await multipart.uploadPart(part,bytes);
    await run(env,'INSERT INTO upload_parts(file_id,part_number,etag,size,digest) VALUES(?,?,?,?,?) ON CONFLICT(file_id,part_number) DO NOTHING',file.id,part,stored.etag,expected,digest);return json({number:part,etag:stored.etag});
  }
  if(request.method==='POST'&&url.searchParams.get('action')==='complete'){
    const parts=await rows(env,'SELECT * FROM upload_parts WHERE file_id=? ORDER BY part_number',file.id),count=Math.ceil(file.size/PART);if(parts.length!==count||parts.reduce((sum,p)=>sum+p.size,0)!==file.size||parts.some((p,index)=>p.part_number!==index+1))fail('分片尚未完整送达。',409);
    await multipart.complete(parts.map(p=>({partNumber:p.part_number,etag:p.etag})));
    const object=await env.BUCKET.head(file.storage_path);if(!object||object.size!==file.size)fail('原件大小校验失败。',409);return json({complete:true});
  }
  fail('不支持的传输操作。',405);
}
export async function fileRequest(request,env,fileId,url){
  if(!['GET','HEAD'].includes(request.method))fail('不支持的文件操作。',405);
  const cap=await verifyCapability(env,url.searchParams.get('c'),'read');if(cap.file!==fileId)fail('无权读取此文件。',403);
  const file=await first(env,`SELECT f.* FROM upload_files f JOIN upload_sessions s ON s.id=f.session_id WHERE f.id=? AND s.library_id=? AND s.deleted_at IS NULL AND f.uploaded_at IS NOT NULL`,fileId,cap.library);if(!file)fail('原件不存在或文献已删除。',404);
  const object=request.method==='HEAD'?await env.BUCKET.head(file.storage_path):await env.BUCKET.get(file.storage_path,{range:request.headers});if(!object)fail('原件暂不可用。',404);
  const headers=new Headers({'Content-Type':file.mime,'Cache-Control':'private, no-store','Referrer-Policy':'no-referrer','X-Content-Type-Options':'nosniff','Accept-Ranges':'bytes','Content-Disposition':`inline; filename*=UTF-8''${encodeURIComponent(file.name)}`});object.writeHttpMetadata?.(headers);headers.set('ETag',object.httpEtag);
  if(object.range){headers.set('Content-Range',`bytes ${object.range.offset}-${object.range.offset+object.range.length-1}/${object.size}`);headers.set('Content-Length',String(object.range.length));}else headers.set('Content-Length',String(object.size));
  return new Response(request.method==='HEAD'?null:object.body,{status:object.range?206:200,headers});
}
