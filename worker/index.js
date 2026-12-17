import {exportCases} from './layout-cases.js';
import {json,readBody,first,rows,run,query,fail,now,readObject} from './common.js';
import {accountAction,currentAccount} from './accounts.js';
import {readBrowserSession,sessionCookie} from './browser-session.js';
import {libraryAction,moreEntries,documentPages} from './library.js';
import {uploadAction,transferRequest,fileRequest,removeSession,tokenSession} from './uploads.js';
import {studyAction,workOne,updateSessionState,checkAIConnection} from './ai.js';
import {aiSettingsAction} from './ai-settings.js';
import {READING_LAYOUT_VERSION} from '../src/reading-semantics.js';
import {saveLocalDraft} from './recovery.js';

async function cleanupOne(env,library){
  const cutoff=new Date(Date.now()-30*86400*1000).toISOString();
  const session=await first(env,`SELECT s.id,s.library_id FROM upload_sessions s LEFT JOIN library_entries e ON e.library_id=s.library_id AND e.kind='doc' AND e.entry_id='cloud-'||s.id WHERE s.library_id=? AND (s.deleted_at<? OR e.deleted=1 OR(s.completed_at IS NULL AND s.expires_at<?)) ORDER BY s.created_at LIMIT 1`,library,cutoff,cutoff);
  if(session)await removeSession(env,{library_id:library},session.id);
  await run(env,'DELETE FROM account_sessions WHERE expires_at<?',Date.now());
  await run(env,"DELETE FROM request_limits WHERE start<? AND key NOT LIKE 'ai-provider-block:%'",Date.now()-48*3600*1000);
}
function sameOrigin(request,url){
  if(request.headers.get('sec-fetch-site')==='cross-site'||request.headers.get('origin')&&request.headers.get('origin')!==url.origin)fail('请从本站页面发起操作。',403);
}
export async function apiRequest(request,env,ctx){
  const url=new URL(request.url),path=url.pathname;
  if(!env.DB||!env.BUCKET)fail('数据库或私有存储尚未部署，请联系管理员。',503);
  if(path==='/api/health')return json({ok:true,backend:'chatgpt-sites',database:'D1',files:'private R2',aiConfigured:Boolean(env.OPENAI_API_KEY),publicRegistration:false});
  const upload=path.match(/^\/api\/uploads\/([a-f0-9-]{36})$/);if(upload){sameOrigin(request,url);return transferRequest(request,env,upload[1],url);}
  const file=path.match(/^\/api\/files\/([a-f0-9-]{36})$/);if(file)return fileRequest(request,env,file[1],url);
  if(request.method!=='POST')fail('不支持的请求方式。',405);sameOrigin(request,url);
  if(!request.headers.get('content-type')?.startsWith('application/json'))fail('请使用 JSON 提交请求。',415);
  const body=await readBody(request);
  const browserToken=readBrowserSession(request);
  if(path==='/api/scribe-accounts'){
    if(!body.token)body.token=browserToken;
    const result=await accountAction(request,env,body);
    const response=json(body.browserSession&&['login','me'].includes(body.action)?{user:result.user,cookieSession:true}:result);
    if(body.browserSession&&['login','me'].includes(body.action))response.headers.set('Set-Cookie',sessionCookie(request,result.token||body.token));
    if(body.action==='logout')response.headers.set('Set-Cookie',sessionCookie(request,''));
    return response;
  }
  if(!body.libraryKey&&browserToken)body.libraryKey=browserToken;
  if(path==='/api/scribe-beta')fail('内测码已停用，请使用管理员提供的账号密码登录。',410);
  if(path==='/api/scribe-mobile-upload'){
    const result=await uploadAction(env,body,url.origin);
    return json(result);
  }
  const account=await currentAccount(env,{libraryKey:body.libraryKey,expectedAccountId:body.expectedAccountId});
  if(path==='/api/library-entries')return json(await moreEntries(env,account,body));
  if(path==='/api/document-pages')return json(await documentPages(env,account,String(body.sessionId||''),body.cursor,url.origin));
  if(path==='/api/scribe-library'){
    const result=await libraryAction(env,account,body);
    if(body.action==='sync')ctx.waitUntil(cleanupOne(env,account.library_id).catch(()=>{}));
    return json(result);
  }
  if(path==='/api/scribe-ai-settings')return json(await aiSettingsAction(env,account,body));
  if(path==='/api/scribe-study')return json(await studyAction(env,account,body));
  if(path==='/api/scribe-ocr'||path==='/api/scribe-queue'){
    if(body.action==='layoutCases')return json(await exportCases(env,account,body));
    if(body.action==='saveLocalDraft')return json(await saveLocalDraft(env,account,body));
    if(body.action==='retryBook'){
      const session=await first(env,'SELECT id FROM upload_sessions WHERE id=? AND library_id=? AND completed_at IS NOT NULL AND deleted_at IS NULL',String(body.sessionId||''),account.library_id);
      if(!session)fail('未找到可重试的文献。',404);
      const result=await run(env,"UPDATE upload_files SET ocr_status='pending',ocr_error='',attempts=0,retry_at=0,lease_id=NULL,lease_until=NULL WHERE session_id=? AND role='page' AND ocr_status='error'",session.id);
      await run(env,"DELETE FROM request_limits WHERE key IN (SELECT 'ai-wait:' || id FROM upload_files WHERE session_id=?)",session.id);
      await updateSessionState(env,session.id);
      return json({queued:result.meta.changes});
    }
    if(body.action==='reformatBook'){
      const session=await first(env,'SELECT id FROM upload_sessions WHERE id=? AND library_id=? AND completed_at IS NOT NULL AND deleted_at IS NULL',String(body.sessionId||''),account.library_id);
      if(!session)fail('未找到可整理的文献。',404);
      let queued=0;const cursor=body.cursor===undefined?-1:Number(body.cursor);
      if(!Number.isSafeInteger(cursor)||cursor< -1)fail('无效的分页游标。',400);
      // Bound both memory and Worker subrequests, even for very large books.
      const files=await rows(env,"SELECT id,queue_order,result_path FROM upload_files WHERE session_id=? AND role='page' AND mime LIKE 'image/%' AND result_path IS NOT NULL AND queue_order>? ORDER BY queue_order LIMIT 40",session.id,cursor);
      for(const file of files){
        const saved=await readObject(env,file.result_path,{});
        if((saved.layoutVersion||0)>=READING_LAYOUT_VERSION)continue;
        const result=await run(env,"UPDATE upload_files SET ocr_stage='layout',ocr_status='pending',ocr_error='',attempts=0,retry_at=0,lease_id=NULL,lease_until=NULL WHERE id=? AND result_path=? AND ocr_status IN ('complete','error')",file.id,file.result_path);
        queued+=result.meta.changes;
      }
      await updateSessionState(env,session.id);return json({queued,nextCursor:files.length===40?files.at(-1).queue_order:null});
    }
    if(body.action==='processNext')return json(await workOne(env,account.library_id,body.sessionId?String(body.sessionId):undefined,{timeout:65000}));
    if(body.retry===true&&body.token){
      const session=await tokenSession(env,body.token);if(session.library_id!==account.library_id)fail('无权重试此文献。',403);
      await run(env,"UPDATE upload_files SET ocr_status='pending',ocr_error='',attempts=0,retry_at=0,lease_id=NULL,lease_until=NULL WHERE session_id=? AND role='page' AND ocr_status='error'",session.id);await updateSessionState(env,session.id);
    }
    if(body.action==='retry'||body.action==='reformat'){
      const file=await first(env,`SELECT f.* FROM upload_files f JOIN upload_sessions s ON s.id=f.session_id WHERE f.id=? AND s.library_id=? AND s.deleted_at IS NULL`,String(body.fileId||''),account.library_id);if(!file)fail('页面不存在。',404);
      if(body.action==='reformat'){
        if(!file.mime.startsWith('image/')||!file.result_path)fail('此页需要先完成原图文字识别。',409);
        const result=await run(env,"UPDATE upload_files SET ocr_stage='layout',ocr_status='pending',ocr_error='',attempts=0,retry_at=0,lease_id=NULL,lease_until=NULL WHERE id=? AND ocr_status IN ('complete','error')",file.id);
        if(!result.meta.changes)fail('此页已在处理队列中。',409);
      }else{
        await run(env,"UPDATE upload_files SET ocr_status='pending',ocr_error='',attempts=0,retry_at=0,lease_id=NULL,lease_until=NULL WHERE id=? AND ocr_status='error'",file.id);
      }
      await updateSessionState(env,file.session_id);
    }
    return json({queued:true});
  }
  if(path==='/api/export-index'){
    const entries=await rows(env,'SELECT kind,entry_id,revision,deleted FROM library_entries WHERE library_id=? ORDER BY kind,entry_id',account.library_id);
    const sessions=await rows(env,'SELECT id,file_count,title,deleted_at,ocr_status FROM upload_sessions WHERE library_id=? ORDER BY created_at',account.library_id);
    return json({format:'scribe-sites-v1',exportedAt:now(),entries,sessions});
  }
  fail('接口不存在。',404);
}
export function createWorker(serveStatic){
  return {
    async fetch(request,env,ctx){
      try{
        const url=new URL(request.url);
        if(url.pathname.startsWith('/api/'))return await apiRequest(request,env,ctx);
        return await serveStatic(request,env);
      }catch(error){
        // Never log credentials, request bodies, page contents, signed URLs or upstream raw errors.
        return json({error:error.status?error.message:'服务暂不可用，请稍后重试；已保存的数据不会清空。'},error.status||500);
      }
    },
    async scheduled(_event,env,ctx){
      // Optional external scheduler hook. No timer is silently provisioned by this source.
      const libraries=await rows(env,'SELECT library_id FROM accounts WHERE disabled=0 LIMIT 20');
      ctx.waitUntil(Promise.allSettled(libraries.map(a=>Promise.allSettled([workOne(env,a.library_id),cleanupOne(env,a.library_id)]))));
    }
  };
}
