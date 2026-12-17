import {rememberCase} from './layout-cases.js';
import {generatePassage} from './review-passage.js';
import {LEGACY_LAYOUT_FORMAT_ERROR,layoutFormatError,parseLayoutJson} from './layout-json.js';
import {MAX_AI_LANES,plannedLanes,lanesAfterCooldown} from '../src/queue-parallelism.js';
import {qwenChatOptions} from './ai-model-selection.js';
import {BILLING_MESSAGES,providerBlock,recordProviderBlock,pauseBlockedLibrary,clearProviderBlock} from './ai-availability.js';
import {TRANSCRIBE_LAYOUT_PROMPT,COMBINED_LAYOUT_PROMPT,BILINGUAL_LAYOUT_PROMPT,ENGLISH_LAYOUT_RECOVERY_PROMPT,VERIFY_BOXES_PROMPT,REBUILD_BOX_LAYOUT_PROMPT,TRANSLATE_PROMPT,DEFINE_PROMPT,EXPLAIN_PROMPT} from './prompts.js';
import {id,now,hash,query,first,rows,run,fail,limit,readObject,writeObject} from './common.js';
import {configuredAIKey,pauseAIQueue,readAISettings} from './ai-settings.js';
import {BOX_PROOF_ERROR,BOX_RECHECK_ERROR,LEGACY_BOX_ERROR,LEGACY_BOX_INVENTORY_ERROR,LEGACY_BOX_PROOF_ERROR,validateLayoutPlan,verifyBoxInventory} from './layout-plan.js';
import {READING_LAYOUT_VERSION} from '../src/reading-semantics.js';
import {LEGACY_BLOCK_ERROR,validatePageLayout} from './page-layout.js';
import {dictionaryEntry} from './dictionary.js';
import {cleanReadingParagraphs,needsChineseTranslation} from '../src/reading-cleanup.js';

export const splitParagraphs=text=>String(text||'').replace(/<br\s*\/?>/gi,'\n').replace(/\r\n?/g,'\n').split(/\n[ \t]*\n+/).map(p=>p.replace(/[ \t]*\n[ \t]*/g,' ').replace(/[ \t]{2,}/g,' ').trim()).filter(Boolean);
export function parseResponse(payload){
  if(payload.status&&payload.status!=='completed')fail('AI 响应未完整完成，原文和原件已保留，请重试。',502);
  if(payload.error)fail('AI 服务暂不可用，请稍后重试。',502);
  const text=payload.output_text||payload.output?.filter(i=>i.type==='message').flatMap(i=>i.content||[]).filter(i=>i.type==='output_text').map(i=>i.text||'').join('');
  if(typeof text!=='string'||!text.trim())fail('AI 没有返回完整内容，请重试。',502);return text.trim();
}
// Honor provider pacing; a fixed 20s retry can repeatedly hit a 60s token window.
export function retryDelay(headers, stamp=Date.now()) {
  const delays=[];
  const after=headers.get('retry-after');
  if(after){const value=Number(after);delays.push(Number.isFinite(value)?value*1000:Date.parse(after)-stamp);}
  for(const suffix of ['requests','tokens','project-tokens']){
    const remaining=headers.get('x-ratelimit-remaining-'+suffix);
    if(remaining!==null&&Number(remaining)>0)continue;
    const reset=headers.get('x-ratelimit-reset-'+suffix)||'';
    const units={ms:1,s:1000,m:60000,h:3600000};let delay=0;
    for(const match of reset.matchAll(/(\d+(?:\.\d+)?)(ms|s|m|h)/g))delay+=Number(match[1])*units[match[2]];
    if(delay)delays.push(delay);
  }
  return Math.max(8000,...delays.filter(Number.isFinite),delays.length?0:60000)+1000;
}
export async function requestAI(env,library,prompt,parts=[],{settings,model,maxOutputTokens,fetcher=fetch,timeout=25000,allowFallback=false,probe=false,isolated=false,layoutObject=false}={}){
  settings ||= await readAISettings(env);
  model ||= settings.studyModel;
  const blocked=probe?null:await providerBlock(env,settings.provider);
  if(blocked)fail(blocked.message,402);
  const apiKey = await configuredAIKey(env,settings);
  if(!apiKey || !settings.endpoint)fail('AI 服务尚未配置。原件与待处理任务已安全保存。',503);
  await limit(env,'ai:'+library,10000,3600*1000);
  const body={model,stream:false,store:false,input:[{role:'user',content:[{type:'input_text',text:prompt},...parts]}]};
  body.max_output_tokens=maxOutputTokens||4096;
  const chat=settings.protocol==='chat';
  const chatBody={model,stream:false,max_tokens:body.max_output_tokens,messages:[{role:'user',content:[{type:'text',text:prompt},...parts.map(part=>part.type==='input_image'?{type:'image_url',image_url:{url:part.image_url,detail:part.detail||'high'}}:part)]}]};
  const deadline=Date.now()+timeout;
  const fallback='gpt-5.4-mini';
  const candidates=allowFallback&&settings.provider==='cloud'&&model!==fallback?[model,fallback]:[model];
  let response,payload,earliest=Infinity;
  for(const candidate of candidates){
    const cooldownKey='ai-model-cooldown:'+settings.provider+':'+candidate;
    const cooldown=await first(env,'SELECT start FROM request_limits WHERE key=?',cooldownKey);
    response=null;payload=null;
    if(!probe&&cooldown?.start>Date.now()){earliest=Math.min(earliest,cooldown.start);continue;}
    try {
      const qwenOptions=chat?qwenChatOptions(settings.endpoint,candidate):{};
      const structured=layoutObject&&qwenOptions.enable_thinking===false?{response_format:{type:'json_object'}}:{};
      const payload=chat?{...chatBody,...qwenOptions,...structured}:body;
      response=await fetcher(settings.endpoint,{method:'POST',headers:{Authorization:'Bearer '+apiKey,'Content-Type':'application/json'},body:JSON.stringify({...payload,model:candidate}),redirect:'manual',signal:AbortSignal.timeout(Math.max(1,deadline-Date.now()))});
    } catch(error) {
      const timedOut=['TimeoutError','AbortError'].includes(error.name);
      fail(timedOut?'AI 请求超时，已保存的进度可继续。':'站点暂时无法连接 AI 服务。',timedOut?504:503);
    }
    // Do not forward credentials across an unexpected redirect.
    if(response.status>=300&&response.status<400)fail('AI 服务地址返回了重定向，请管理员核对接口地址。',424);
    try{payload=await response.json();}catch{if(response.ok)fail('AI 服务返回异常，请稍后重试。',502);payload={};}
    const code=payload.error?.code||payload.code||payload.error?.type;
    if(BILLING_MESSAGES[code]){if(!isolated)await recordProviderBlock(env,settings.provider,code);fail(BILLING_MESSAGES[code],402);}
    if(response.status===429){
      if(isolated)throw Object.assign(new Error('服务商正在限流，请稍后再检测；当前设置未更改。'),{status:429});
      const resume=Date.now()+retryDelay(response.headers);
      console.warn('scribe-ai-backpressure',JSON.stringify({model:candidate,status:429,code:code||'unknown',retryMs:resume-Date.now(),requestId:response.headers.get('x-request-id'),remainingTokens:response.headers.get('x-ratelimit-remaining-tokens'),remainingProjectTokens:response.headers.get('x-ratelimit-remaining-project-tokens')}));
      await run(env,`INSERT INTO request_limits(key,start,count) VALUES(?,?,1)
        ON CONFLICT(key) DO UPDATE SET start=MAX(start,excluded.start)`,cooldownKey,resume);
      earliest=Math.min(earliest,resume);
      response=null;
      continue;
    }
    if(['model_not_found','ModelNotFound'].includes(code)&&candidate!==candidates.at(-1))continue;
    model=candidate;
    break;
  }
  if(!response){
    const delay=Number.isFinite(earliest)?Math.max(1000,earliest-Date.now()):60000;
    if(!isolated)await pauseAIQueue(env,delay);
    throw Object.assign(new Error('AI 服务限流，已保存进度并等待恢复。'),{status:429,retryAfterMs:delay});
  }
  if(!response.ok){
    const code=payload.error?.code||payload.code||payload.error?.type;
    if(BILLING_MESSAGES[code]){if(!isolated)await recordProviderBlock(env,settings.provider,code);fail(BILLING_MESSAGES[code],402);}
    if(response.status===401||['InvalidApiKey','invalid_api_key'].includes(code))throw Object.assign(new Error('API Key 无效、已过期，或与服务地址不匹配。请在服务商控制台检查后重新填写。'),{status:424,aiReason:'key'});
    if(['model_not_found','ModelNotFound'].includes(code))fail('模型不存在，或当前 API Key 无权调用它。',424);
    if(code==='AccessDenied.Unpurchased')throw Object.assign(new Error('当前账号未开通 AI 模型服务，请在服务商控制台检查开通状态。'),{status:424,aiReason:'service'});
    if(response.status===403)fail('当前 API Key 无权调用此模型，请检查密钥的模型权限和所属业务空间。',424);
    if(response.status===404)fail('服务商找不到模型或接口，请核对 Base URL 和接口格式。',424);
    if(response.status===400)fail('当前 AI 模型拒绝了请求格式，请检查是否支持所选接口和所需的输入类型。',424);
    fail('AI 服务暂不可用，原页和已有正文已保留。',502);
  }
  if(chat){
    const choice=payload.choices?.[0];
    if(layoutObject&&choice?.finish_reason==='length')layoutFormatError();
    if(!choice||choice.finish_reason!=='stop'||typeof choice.message?.content!=='string')fail('AI 响应未完整完成，或没有返回可用文本，请检查模型和输出长度。',502);
    payload={status:'completed',output_text:choice.message.content,usage:{input_tokens:payload.usage?.prompt_tokens||0,output_tokens:payload.usage?.completion_tokens||0}};
  }
  const text=parseResponse(payload),usage=payload.usage||{};
  await run(env,'INSERT INTO ai_usage(id,library_id,model,input_tokens,output_tokens,cached_tokens,created_at) VALUES(?,?,?,?,?,?,?)',id(),library,model,usage.input_tokens||0,usage.output_tokens||0,usage.input_tokens_details?.cached_tokens||0,now());return text;
}
export function parseArray(text,count){let value;try{value=JSON.parse(text.replace(/^\s*```(?:json)?\s*/,'').replace(/\s*```\s*$/,''));}catch{fail('AI 返回的格式不完整，请重试。',502);}if(!Array.isArray(value)||value.length!==count)fail('AI 返回的条数与原文不一致，已保留原文，请重试。',502);return value;}
function toBase64(bytes){if(typeof bytes.toBase64==='function')return bytes.toBase64();let result='';for(let offset=0;offset<bytes.length;offset+=16384)result+=String.fromCharCode(...bytes.subarray(offset,offset+16384));return btoa(result);}
export async function extractDocx(bytes){
  const view=new DataView(bytes.buffer,bytes.byteOffset,bytes.byteLength);let end=-1;
  for(let i=bytes.length-22;i>=Math.max(0,bytes.length-66000);i--)if(view.getUint32(i,true)===0x06054b50){end=i;break;}
  if(end<0)fail('DOCX 文档损坏或不是有效的 ZIP 文件。');
  let cursor=view.getUint32(end+16,true);const count=view.getUint16(end+10,true);
  for(let n=0;n<count;n++){
    if(cursor+46>bytes.length||view.getUint32(cursor,true)!==0x02014b50)break;
    const method=view.getUint16(cursor+10,true),size=view.getUint32(cursor+20,true),expanded=view.getUint32(cursor+24,true),nameSize=view.getUint16(cursor+28,true),extra=view.getUint16(cursor+30,true),comment=view.getUint16(cursor+32,true),local=view.getUint32(cursor+42,true),name=new TextDecoder().decode(bytes.subarray(cursor+46,cursor+46+nameSize));
    if(name==='word/document.xml'){
      if(expanded>8*1024**2)fail('DOCX 正文过大，请分章导入。',413);
      const start=local+30+view.getUint16(local+26,true)+view.getUint16(local+28,true),data=bytes.subarray(start,start+size);
      if(![0,8].includes(method))fail('DOCX 压缩格式不支持。');
      const stream=method===0?new Blob([data]).stream():new Blob([data]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
      const reader=stream.getReader(),chunks=[];let total=0;for(;;){const {value,done}=await reader.read();if(done)break;total+=value.length;if(total>8*1024**2){await reader.cancel();fail('DOCX 解压内容过大，请分章导入。',413);}chunks.push(value);}
      const xml=await new Blob(chunks).text();return xml.replace(/<\/w:p>/g,'\n\n').replace(/<w:tab[^>]*\/>/g,'\t').replace(/<w:br[^>]*\/>/g,'\n').replace(/<[^>]*>/g,'').replace(/&lt;/g,'<').replace(/&gt;/g,'>').replace(/&quot;/g,'"').replace(/&apos;/g,"'").replace(/&amp;/g,'&').trim();
    }
    cursor+=46+nameSize+extra+comment;
  }
  fail('DOCX 中没有找到正文。');
}
async function imagePart(env,file){const original=await env.BUCKET.get(file.storage_path);if(!original)fail('原件暂不可用，请重试。',404);if(original.size>8*1024**2)fail('此图片超过视觉处理上限；原件已保留，请使用页面压缩后重试。',413);return {type:'input_image',image_url:`data:${file.mime};base64,${toBase64(new Uint8Array(await original.arrayBuffer()))}`};}
export async function translateResult(env,library,result,session,{timeout=65000,settings,fetcher,maxBlocks=48,allowFallback=false}={}){
  settings ||= await readAISettings(env);
  const paragraphs=cleanReadingParagraphs(result.paragraphs?.length?result.paragraphs:splitParagraphs(result.text).map(text=>({text,translation:''})));
  const indices=[];let size=0;
  for(let n=0;n<paragraphs.length;n++){if(!needsChineseTranslation(paragraphs[n]))continue;if(indices.length&&(indices.length>=maxBlocks||size+paragraphs[n].text.length>8000))break;indices.push(n);size+=paragraphs[n].text.length;}
  if(!paragraphs.length)fail('缺少可核对的正文，请重新识别原件。',422);
  if(!indices.length)return {...result,paragraphs};
  const prompt=TRANSLATE_PROMPT+'\n\n'+indices.map((n,p)=>`${p+1}. ${paragraphs[n].text}`).join('\n\n');
  const translated=parseArray(await requestAI(env,library,prompt,[],{model:settings.textModel,settings,maxOutputTokens:Math.min(12000,Math.max(2048,Math.ceil(size*1.2)+512)),timeout,fetcher,allowFallback}),indices.length);
  let valid=0;
  indices.forEach((n,p)=>{
    const value=translated[p];
    if(typeof value==='string'&&/[\u3400-\u9fff]/.test(value)){
      paragraphs[n]={...paragraphs[n],translation:value.trim(),translationChecked:true};valid++;
    }
  });
  if(!valid)fail('AI 未返回完整中文译文，已保留原文和已有译文，稍后重试。',502);
  return {...result,paragraphs};
}
// The complete status is published only once every original reading page has
// reached the final checkpoint, after its translated result was saved.
export const BILINGUAL_STAGE='bilingual';
const FORMAT_RECOVERY_STAGE='layout-format';
export async function updateSessionState(env,sessionId){
  await run(env,`UPDATE upload_sessions SET ocr_status=CASE
    WHEN EXISTS(SELECT 1 FROM upload_files WHERE session_id=? AND role='page' AND ocr_status IN ('pending','retry','processing')) THEN 'processing'
    WHEN file_count>0 AND file_count=(SELECT COUNT(*) FROM upload_files WHERE session_id=? AND role='page' AND uploaded_at IS NOT NULL AND ocr_status='complete' AND ocr_stage='bilingual' AND result_path IS NOT NULL) THEN 'complete'
    ELSE 'partial' END,updated_at=? WHERE id=? AND completed_at IS NOT NULL`,sessionId,sessionId,now(),sessionId);
}

// Only the retired validation error is eligible. A new rejection requires
// normal retry handling, so a refresh cannot repeatedly spend provider quota.
export async function requeueLegacyReview(env,library,sessionId){
  const changed=await run(env,`UPDATE upload_files SET ocr_status='pending',ocr_stage=CASE WHEN ocr_error=? THEN 'layout-format' WHEN ocr_error IN (?,?) THEN 'layout' ELSE ocr_stage END,attempts=0,retry_at=0
    WHERE role='page' AND ocr_stage IN ('review','layout') AND result_path IS NOT NULL
    AND ocr_status='error' AND lease_id IS NULL AND ocr_error IN (?,?,?,?,?,?,?)
    AND session_id IN (SELECT id FROM upload_sessions WHERE library_id=? AND completed_at IS NOT NULL
      AND deleted_at IS NULL ${sessionId?'AND id=?':''})`,LEGACY_LAYOUT_FORMAT_ERROR,LEGACY_BOX_ERROR,LEGACY_BOX_INVENTORY_ERROR,LEGACY_BLOCK_ERROR,LEGACY_BOX_ERROR,BOX_RECHECK_ERROR,LEGACY_BOX_PROOF_ERROR,LEGACY_BOX_INVENTORY_ERROR,BOX_PROOF_ERROR,LEGACY_LAYOUT_FORMAT_ERROR,library,...(sessionId?[sessionId]:[]));
  if(changed.meta.changes&&sessionId)await updateSessionState(env,sessionId);
  return changed.meta.changes;
}

function reviewCorrection(file,result){
  const reason=file.ocr_error || result.reviewFeedback;
  return reason?'\n上一次审校未通过，请修正：'+reason:'';
}

export async function queueLegacyTranslations(env,library){
  await requeueLegacyReview(env,library);
  // Upgrade existing books without loading or rewriting the originals. Pages
  // with valid saved translations pass the worker's check without an AI call.
  await env.DB.batch([
    query(env,`UPDATE upload_files SET ocr_status='retry',ocr_error='',attempts=0,retry_at=0
      WHERE role='page' AND ocr_status='error' AND lease_id IS NULL
      AND ocr_error IN ('AI 服务连续限流。可从已保存的阶段重试。','本批因 AI 连续限流暂停。可继续处理已保存的进度。')
      AND session_id IN (SELECT id FROM upload_sessions WHERE library_id=? AND completed_at IS NOT NULL AND deleted_at IS NULL)`,library),
    query(env,`UPDATE upload_files SET ocr_stage=CASE WHEN result_path IS NULL THEN 'transcribe' ELSE 'translate' END,
      ocr_status='pending',ocr_error='',attempts=0,retry_at=0 WHERE role='page' AND uploaded_at IS NOT NULL
      AND ocr_status='complete' AND ocr_stage!='bilingual' AND lease_id IS NULL
      AND session_id IN (SELECT id FROM upload_sessions WHERE library_id=? AND completed_at IS NOT NULL AND deleted_at IS NULL)`,library),
    query(env,`UPDATE upload_sessions SET ocr_status='processing',updated_at=?
      WHERE library_id=? AND completed_at IS NOT NULL AND deleted_at IS NULL AND ocr_status!='processing'
      AND EXISTS(SELECT 1 FROM upload_files WHERE session_id=upload_sessions.id AND role='page' AND ocr_status IN ('pending','retry','processing'))`,now(),library)
  ]);
}
export async function workOne(env,library,onlySession,{timeout=25000,fetcher}={}){
  const stamp=Date.now(),lease=id();
  const settings=await readAISettings(env);
  const blocked=await providerBlock(env,settings.provider);
  if(blocked){await pauseBlockedLibrary(env,library,blocked.message);return {worked:false,parallelism:settings.parallelism,blocked};}
  const cooldown=await first(env,'SELECT resume_at FROM scribe_ai_queue_control WHERE id=1');
  const batch=settings.automatic&&onlySession?await first(env,
    'SELECT file_count FROM upload_sessions WHERE id=? AND library_id=? AND completed_at IS NOT NULL AND deleted_at IS NULL',
    onlySession,library):null;
  const ceiling=settings.automatic?MAX_AI_LANES:settings.parallelism;
  const lanes=batch?plannedLanes(batch.file_count,ceiling):ceiling;
  const parallelism=lanesAfterCooldown(lanes,cooldown?.resume_at,stamp);
  // Count and claim in one SQLite write statement, including across tabs and accounts.
  const file=await query(env,`UPDATE upload_files SET lease_id=?,lease_until=?,ocr_status='processing',attempts=attempts+1
    WHERE (SELECT COUNT(*) FROM upload_files WHERE lease_id IS NOT NULL AND lease_until>?)<?
    AND NOT EXISTS (SELECT 1 FROM scribe_ai_queue_control WHERE id=1 AND resume_at>?)
    AND id=(SELECT f.id FROM upload_files f JOIN upload_sessions s ON s.id=f.session_id
      JOIN accounts a ON a.library_id=s.library_id
      WHERE f.role='page' AND f.uploaded_at IS NOT NULL AND s.completed_at IS NOT NULL AND s.deleted_at IS NULL
      AND a.disabled=0 AND s.library_id=? ${onlySession?'AND s.id=?':''}
      AND f.ocr_status IN ('pending','retry','processing') AND f.retry_at<=?
      AND (f.lease_until IS NULL OR f.lease_until<=?)
      ORDER BY s.created_at,CASE f.ocr_stage WHEN 'translate' THEN 0 WHEN 'review' THEN 1 WHEN 'layout' THEN 2 WHEN 'layout-format' THEN 2 ELSE 3 END,f.queue_order LIMIT 1) RETURNING *`,
    lease,stamp+120000,stamp,parallelism,stamp,library,...(onlySession?[onlySession]:[]),stamp,stamp).first();
  if(!file){
    const control=await first(env,'SELECT resume_at FROM scribe_ai_queue_control WHERE id=1');
    return {worked:false,parallelism,retryAfterMs:Math.max(0,(control?.resume_at||0)-Date.now())};
  }
  let assisted=false,prior;
  try{
    let result=await readObject(env,file.result_path,{text:'',paragraphs:[]}),stage=file.ocr_stage,next='translate';
    prior=result;
    assisted=result.source==='local-ocr-assist'&&['layout','review',FORMAT_RECOVERY_STAGE].includes(stage);
    if(stage==='transcribe'){
      if(result.source==='local-ocr-assist')result={text:'',paragraphs:[]};
      if(/\.txt$/i.test(file.name)){const object=await env.BUCKET.get(file.storage_path);if(object.size>8*1024**2)fail('文本过大，请分章导入。',413);result.text=(await object.text()).trim();}
      else if(/\.docx$/i.test(file.name)){const object=await env.BUCKET.get(file.storage_path);if(object.size>20*1024**2)fail('DOCX 过大，请分章导入。',413);result.text=await extractDocx(new Uint8Array(await object.arrayBuffer()));}
      else if(file.mime.startsWith('image/')){
        const plain=file.attempts>1;
        const combined=await requestAI(env,library,plain?PROMPT:TRANSCRIBE_LAYOUT_PROMPT,[await imagePart(env,file)],{timeout,settings,model:settings.ocrModel,maxOutputTokens:Math.min(12000,4096*2**Math.min(file.attempts-1,2)),fetcher,allowFallback:true,layoutObject:!plain});
        if(/^\s*(?:\x60\x60\x60(?:json)?\s*)?\{/i.test(combined)){
          try{
            const raw=parseLayoutJson(combined);
            if(typeof raw.draft!=='string')fail('识别初稿缺失，请重试。',502);
            result.text=raw.draft;
            try{result.layoutPlan=validateLayoutPlan(JSON.stringify(raw));}
            catch(error){
              if(!result.text.trim())throw error;
              await rememberCase(env,library,file,error);
              result.reviewFeedback=error.message;
            }
          }catch(error){fail(error.status?error.message:'图文识别响应不完整，稍后重试。',502);}
        }else result.text=combined;
        next='review';
      }else fail('PDF 应先由导入页自动拆成阅读页；请用新版上传页面重新导入。',415);
      const draft=/^NO_TEXT$/i.test(result.text)?'':result.text;
      result.paragraphs=cleanReadingParagraphs(splitParagraphs(draft).map(text=>({text,translation:''})));
      if(!result.paragraphs.length&&next!=='review')fail('这一页没有可阅读的正文，请检查原件。',422);
      if(!result.paragraphs.length&&prior?.text)fail('本次未恢复更多文字，已保留已有初稿。',502);
      result.text=result.paragraphs.map(block=>block.text).join('\n\n');
    }else if(['review','layout',FORMAT_RECOVERY_STAGE].includes(stage)){
      const compact=stage===FORMAT_RECOVERY_STAGE;
      // Each visual pass is a separate lease: no doubled timeout or lost draft.
      if(!compact&&result.boxNeedsRebuild){
        const revision=await requestAI(env,library,REBUILD_BOX_LAYOUT_PROMPT+'\n本页识别稿：\n'+result.text,
          [await imagePart(env,file)],{timeout,settings,model:settings.reviewModel,maxOutputTokens:Math.min(16000,Math.max(6000,result.text.length*2)),fetcher,allowFallback:true,layoutObject:true});
        const raw=parseLayoutJson(revision);
        if(!Array.isArray(raw?.blocks))fail('重排未返回完整阅读块，原图仍保留。',502);
        const candidate=validatePageLayout(JSON.stringify(raw.blocks),result.text,result.paragraphs,null,{acceptTranslations:true});
        if(candidate.paragraphs.length!==raw.blocks.length)fail('重排含空阅读块，无法核对框注编号。',502);
        try{
          const {inventory,boxBlockRanges}=verifyBoxInventory(JSON.stringify({boxes:raw.boxes}),result.layoutPlan,candidate.paragraphs);
          result=validatePageLayout(JSON.stringify(candidate.paragraphs),result.text,result.paragraphs,inventory,{acceptTranslations:true,boxBlockRanges});
        }catch(error){
          if(['box','box-inventory'].includes(error.layoutIssue))fail('原图重排后仍无法核对框的边界，原图及识别稿已保留。',502);
          throw error;
        }
        next=result.blank||!result.paragraphs.some(needsChineseTranslation)?BILINGUAL_STAGE:'translate';
      }else if(!compact&&result.boxReviewBlocks){
        const transcript=result.boxReviewBlocks.map((block,index)=>`[${index+1}] (${block.kind}) ${block.text}`).join('\n\n');
        const proof=await requestAI(env,library,VERIFY_BOXES_PROMPT+'\n本页已核对阅读块：\n'+transcript,[await imagePart(env,file)],
          {timeout,settings,model:settings.reviewModel,maxOutputTokens:3000,fetcher,allowFallback:true,layoutObject:true});
        try{
          const {inventory,boxBlockRanges}=verifyBoxInventory(proof,result.layoutPlan,result.boxReviewBlocks);
          result=validatePageLayout(JSON.stringify(result.boxReviewBlocks),result.text,result.paragraphs,inventory,{acceptTranslations:true,boxBlockRanges});
          next=result.blank||!result.paragraphs.some(needsChineseTranslation)?BILINGUAL_STAGE:'translate';
        }catch(error){
          if(!['box','box-inventory'].includes(error.layoutIssue))throw error;
          // An existing block may straddle the edge of the actual frame.
          // A fresh pass rebuilds block boundaries from the image and draft.
          result={...result,boxNeedsRebuild:true};
          next='layout';
        }
      }else if(compact||stage==='layout'||![3,READING_LAYOUT_VERSION].includes(result.layoutPlan?.version)){
        const prompt=compact?ENGLISH_LAYOUT_RECOVERY_PROMPT:COMBINED_LAYOUT_PROMPT;
        const plan=await requestAI(env,library,prompt+'\n本页初稿：'+result.text+reviewCorrection(file,result),[await imagePart(env,file)],{timeout,settings,model:settings.reviewModel,maxOutputTokens:Math.min(16000,Math.max(4096,Math.ceil(result.text.length*1.6)+2000)*2**Math.min(file.attempts-1,1)),fetcher,allowFallback:true,layoutObject:true});
        const raw=parseLayoutJson(plan);
        if(compact&&!Array.isArray(raw?.blocks))layoutFormatError();
        let inventory;
        let verifyBoxes=false;
        try{inventory=validateLayoutPlan(plan);}
        catch(error){
          if(error.layoutIssue!=='box-inventory'||!Array.isArray(raw.blocks))throw error;
          // Never accept an incomplete box inventory. Keep the other verified
          // structure and route the candidate text to an independent check.
          inventory=validateLayoutPlan(JSON.stringify({...raw,boxes:[]}));
          verifyBoxes=true;
        }
        result={...result,layoutPlan:inventory};next='review';
        if(compact){
          delete result.boxNeedsRebuild;
          delete result.boxReviewBlocks;
        }
        if(Array.isArray(raw.blocks)){
          const answer=JSON.stringify(raw.blocks);
          if(!verifyBoxes){
            try{
              result=validatePageLayout(answer,result.text,result.paragraphs,inventory,{acceptTranslations:true});
              next=result.blank||!result.paragraphs.some(needsChineseTranslation)?BILINGUAL_STAGE:'translate';
            }catch(error){
              if(!error.status)throw error;
              verifyBoxes=error.layoutIssue==='box';
              result.reviewFeedback=error.message;
            }
          }
          if(verifyBoxes){
            const candidate=validatePageLayout(answer,result.text,result.paragraphs,null,{acceptTranslations:true});
            result={...result,boxReviewBlocks:candidate.paragraphs};
            next='layout';
          }
        }
      }else{
        // Review failure is retryable; the successful first pass remains in R2.
        const neighbors=await rows(env,"SELECT queue_order,result_path FROM upload_files WHERE session_id=? AND role='page' AND id!=? AND result_path IS NOT NULL ORDER BY ABS(queue_order-?) LIMIT 2",file.session_id,file.id,file.queue_order);
        const context=[];
        for(const neighbor of neighbors){
          const saved=await readObject(env,neighbor.result_path,{});
          const labels=(saved.paragraphs||[]).filter((block,index)=>index<4||['title','header'].includes(block.kind)).slice(0,5).map(block=>({kind:block.kind,text:String(block.text||'').slice(0,180)}));
          context.push({page:neighbor.queue_order+1,labels});
        }
        const review=await requestAI(env,library,BILINGUAL_LAYOUT_PROMPT+'\n必须落实的本页结构清单：'+JSON.stringify(result.layoutPlan)+'\n相邻页线索（不可借用标题到本页）：'+JSON.stringify(context)+'\n本页页序：'+(file.queue_order+1)+'\n本页初稿：\n'+result.text+reviewCorrection(file,result),[await imagePart(env,file)],{timeout,settings,model:settings.reviewModel,maxOutputTokens:Math.min(16000,Math.max(4096,Math.ceil(result.text.length*1.6)+1500)*2**Math.min(file.attempts-1,1)),fetcher,allowFallback:true,layoutObject:true});
        try{
          result=validatePageLayout(review,result.text,result.paragraphs,result.layoutPlan,{acceptTranslations:true});
          next=result.blank||!result.paragraphs.some(needsChineseTranslation)?BILINGUAL_STAGE:'translate';
        }catch(error){
          if(!['box','heading'].includes(error.layoutIssue))throw error;
          if(result.structureRechecked){
            if(error.layoutIssue!=='box')throw error;
            // Keep only candidate blocks that independently pass transcription
            // checks. The next image pass verifies the actual frames alone.
            const candidate=validatePageLayout(review,result.text,result.paragraphs,null,{acceptTranslations:true});
            result={...result,boxReviewBlocks:candidate.paragraphs};
          }else{
            result={...result,layoutPlan:null,reviewFeedback:error.message,structureRechecked:true};
          }
          next='layout';
        }
      }
    }else if(stage==='translate'){
      result=await translateResult(env,library,result,file.session_id,{timeout,settings,fetcher,maxBlocks:file.attempts>1?12:48,allowFallback:true});next=result.paragraphs.some(needsChineseTranslation)?'translate':BILINGUAL_STAGE;
    }else fail('页面处理阶段无效，请重新排队。',422);
    if(['review','layout',FORMAT_RECOVERY_STAGE].includes(next)){
      result.layoutPasses=(prior.layoutPasses||0)+1;
      if(result.layoutPasses>6)throw Object.assign(new Error('本页结构尚待核对，已保留正文。'),{status:502,layoutIssue:'limit'});
    }
    const path=`results/${library}/${file.id}/${lease}.json`;await writeObject(env,path,result);
    const fallback=result.layoutFallback&&next===BILINGUAL_STAGE;
    const saved=await run(env,'UPDATE upload_files SET result_path=?,ocr_stage=?,ocr_status=?,ocr_error=?,attempts=0,lease_id=NULL,lease_until=NULL,retry_at=0 WHERE id=? AND lease_id=?',path,fallback?'layout':next,fallback?'error':next===BILINGUAL_STAGE?'complete':'pending',fallback?'原图结构待核对，已保留正文与译文。':'',file.id,lease);
    if(!saved.meta.changes)await env.BUCKET.delete(path);
    else await run(env,'DELETE FROM request_limits WHERE key=?','ai-wait:'+file.id);
  }catch(error){
    const visual=['review','layout',FORMAT_RECOVERY_STAGE].includes(file.ocr_stage);
    if((visual||file.ocr_stage==='transcribe')&&(error.status===502||error.layoutIssue))await rememberCase(env,library,file,error);
    if(error.layoutIssue==='format'&&['layout','review'].includes(file.ocr_stage)){
      await run(env,`UPDATE upload_files SET ocr_stage=?,ocr_status='pending',ocr_error=?,attempts=0,
        retry_at=0,lease_id=NULL,lease_until=NULL WHERE id=? AND lease_id=?`,
        FORMAT_RECOVERY_STAGE,error.message,file.id,lease);
      await updateSessionState(env,file.session_id);
      return {worked:true,parallelism};
    }
    if(assisted&&error.status===502&&file.attempts>=2){
      // A new cloud OCR pass replaces the draft only after it succeeds.
      await run(env,`UPDATE upload_files SET ocr_stage='transcribe',ocr_status='pending',
        ocr_error='',attempts=0,retry_at=0,lease_id=NULL,lease_until=NULL WHERE id=? AND lease_id=?`,file.id,lease);
      await updateSessionState(env,file.session_id);
      return {worked:true,parallelism};
    }
    // Failed visual verification must never erase the last usable transcript.
    // The separate fallback flag prevents this draft from being certified bilingual.
    if(visual&&prior?.text&&prior.paragraphs?.length&&error.status===502&&(file.attempts>=3||error.layoutIssue==='limit')){
      const path=`results/${library}/${file.id}/${lease}.json`;
      const draft={...prior,layoutFallback:true,layoutPasses:0};
      delete draft.layoutPlan;delete draft.boxReviewBlocks;delete draft.boxNeedsRebuild;delete draft.structureRechecked;
      await writeObject(env,path,draft);
      const translate=draft.paragraphs.some(needsChineseTranslation);
      const saved=await run(env,`UPDATE upload_files SET result_path=?,ocr_stage=?,ocr_status=?,ocr_error=?,attempts=0,
        retry_at=0,lease_id=NULL,lease_until=NULL WHERE id=? AND lease_id=?`,path,translate?'translate':'layout',translate?'pending':'error','原图结构待核对，已保留正文。',file.id,lease);
      if(!saved.meta.changes)await env.BUCKET.delete(path);
      await updateSessionState(env,file.session_id);
      return {worked:true,parallelism};
    }
    const throttled=error.status===429;
    let waitingTooLong=false;
    if(throttled){
      await run(env,`INSERT INTO request_limits(key,start,count) VALUES(?,?,1) ON CONFLICT(key) DO UPDATE SET count=count+1`,'ai-wait:'+file.id,Date.now());
      const wait=await first(env,'SELECT start FROM request_limits WHERE key=?','ai-wait:'+file.id);
      waitingTooLong=Date.now()-wait.start>30*60*1000;
    }
    // Busy infrastructure does not consume the content-validation retry budget.
    const attempts=throttled?Math.max(0,file.attempts-1):file.attempts;
    const permanent=[402,413,415,422,424].includes(error.status)||waitingTooLong||(!throttled&&attempts>=([503,504].includes(error.status)?3:4));
    await run(env,'UPDATE upload_files SET ocr_status=?,ocr_error=?,lease_id=NULL,lease_until=NULL,attempts=?,retry_at=? WHERE id=? AND lease_id=?',
      permanent?'error':'retry',waitingTooLong?'AI 服务超过 30 分钟未恢复，请管理员检查模型可用额度；原件及已完成进度保留。':error.status?error.message:'处理暂时失败，原件已保留。',attempts,
      Date.now()+Math.max(error.retryAfterMs||0,Math.min(60000,2000*2**attempts)),file.id,lease);

    if(error.status===402)await pauseBlockedLibrary(env,library,error.message);
  }
  await updateSessionState(env,file.session_id);return {worked:true,parallelism};
}
export async function checkAIConnection(env,account,{fetcher}={}){
  if(account.role!=='owner')fail('只有管理员可以检测 AI 连接。',403);
  await limit(env,'ai-check:'+account.library_id,6,600000);
  const settings=await readAISettings(env);
  const models=[...new Set([settings.ocrModel,settings.reviewModel,settings.textModel,settings.studyModel])];
  const checks=await Promise.all(models.map(async model=>{
    try{
      await requestAI(env,account.library_id,'Reply with only OK.',[],{settings,model,maxOutputTokens:512,timeout:15000,fetcher,probe:true});
      return {model,ok:true};
    }catch(error){return {model,ok:false,error:error.status?error.message:'检测暂未完成，请稍后再试。'};}
  }));
  if(checks.every(check=>check.ok))await clearProviderBlock(env,settings.provider);
  return {checks,resumed:checks.every(check=>check.ok)};
}

export async function studyAction(env,account,body,{fetcher}={}){
  const library=account.library_id;
  if(body.action==='passage'){
    return generatePassage(body,prompt=>requestAI(env,library,prompt,[],{
      fetcher,timeout:25000,maxOutputTokens:2400,isolated:true
    }));
  }
  if(body.action==='translate'){
    const file=await first(env,`SELECT f.* FROM upload_files f JOIN upload_sessions s ON s.id=f.session_id WHERE f.id=? AND s.library_id=? AND s.deleted_at IS NULL`,String(body.fileId||''),library);if(!file)fail('未找到这一页。',404);
    if(file.ocr_status!=='complete'&&file.ocr_status!=='error')fail('此页仍在审校或翻译，完成后可阅读译文。',409);
    const result=await readObject(env,file.result_path);if(!result?.text)fail('这一页还没有识别正文。',409);
    if(file.ocr_stage===BILINGUAL_STAGE)return {paragraphs:result.paragraphs};
    // Retain compatibility with older clients without granting the import checkpoint.
    // A recovered English draft may be translated while visual review waits.
    // Keep its review state so translation never falsely certifies OCR quality.
    const translated=await translateResult(env,library,result,file.session_id,{fetcher});
    const path=`results/${library}/${file.id}/${id()}.json`;
    await writeObject(env,path,translated);
    const complete=file.ocr_stage==='translate'&&!translated.layoutFallback&&!translated.paragraphs.some(needsChineseTranslation);
    const updated=await run(env,`UPDATE upload_files SET result_path=?,ocr_stage=CASE WHEN ? THEN 'complete' ELSE ocr_stage END,
      ocr_status=CASE WHEN ? THEN 'complete' ELSE ocr_status END,ocr_error=CASE WHEN ? THEN '' ELSE ocr_error END
      WHERE id=? AND result_path=? AND ocr_status IN ('complete','error') AND lease_id IS NULL`,path,Number(complete),Number(complete),Number(complete),file.id,file.result_path);
    if(!updated.meta.changes){await env.BUCKET.delete(path);fail('此页已更新，请重新打开再试。',409);}
    await updateSessionState(env,file.session_id);return {paragraphs:translated.paragraphs};
  }
  if(!['define','explain'].includes(body.action))fail('不支持的学习操作。');
  const define=body.action==='define',raw=define?body.words:body.items;if(!Array.isArray(raw)||raw.length>(define?24:12))fail('查询条目过多，请分批。');
  const items=raw.map(item=>define?{word:String(item.word||'').trim().slice(0,64),sentence:String(item.sentence||'').trim().slice(0,400)}:{term:String(item.term||'').trim().slice(0,300),sentence:String(item.sentence||'').trim().slice(0,400)});
  if(items.some(item=>define?!/^[A-Za-z][A-Za-z'’-]*$/.test(item.word):!/[A-Za-z]/.test(item.term)))fail('请选择有效的英文词句。');
  const results=[],missing=[],keys=await Promise.all(items.map(item=>hash(library+'|'+body.action+'|'+JSON.stringify(item))));
  for(let n=0;n<items.length;n++){
    const local=define&&await dictionaryEntry(items[n].word);if(local){results[n]=local;continue;}
    const row=await first(env,'SELECT result_path FROM ai_cache WHERE library_id=? AND cache_key=?',library,keys[n]);const cached=row&&await readObject(env,row.result_path);if(cached)results[n]=cached;else missing.push(n);}
  if(missing.length){const prompt=(define?DEFINE_PROMPT:EXPLAIN_PROMPT)+'\n\n'+missing.map((n,p)=>`${p+1}. ${define?'单词':'内容'}：${items[n].word||items[n].term}\n   ${define?'所在句子':'出处语境'}：${items[n].sentence}`).join('\n\n');
    let fresh;
    try{fresh=parseArray(await requestAI(env,library,prompt,[],{maxOutputTokens:4096,timeout:define?8000:25000}),missing.length);}
    catch(error){
      if(!define)throw error;
      for(const index of missing)results[index]={word:items[index].word,found:false};
      return {words:results};
    }
    for(let p=0;p<missing.length;p++){
      const n=missing[p],entry=fresh[p];
      if(!entry||typeof entry!=='object'||(define?!['phonetic','gloss','meaning'].every(k=>typeof entry[k]==='string'):typeof entry.translation!=='string')){
        if(define){results[n]={word:items[n].word,found:false};continue;}
        fail('释义内容不完整，请重试。',502);
      }
      const result=define?{word:items[n].word,phonetic:entry.phonetic,gloss:entry.gloss,meaning:entry.meaning}:{term:items[n].term,translation:entry.translation};
      const path=`cache/${library}/${keys[n]}.json`;await writeObject(env,path,result);await run(env,'INSERT INTO ai_cache(library_id,cache_key,result_path,updated_at) VALUES(?,?,?,?) ON CONFLICT(library_id,cache_key) DO UPDATE SET result_path=excluded.result_path,updated_at=excluded.updated_at',library,keys[n],path,now());results[n]=result;
    }
  }
  return define?{words:results}:{items:results};
}
