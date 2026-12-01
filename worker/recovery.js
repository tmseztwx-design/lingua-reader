import {fail,first,run,id,writeObject} from './common.js';
import {updateSessionState} from './ai.js';
import {cleanReadingParagraphs} from '../src/reading-cleanup.js';

export async function saveLocalDraft(env,account,body) {
  const library = account.library_id;
  const assist = body.assist===true;
  const file = await first(env,`SELECT f.id,f.session_id,f.result_path,f.ocr_stage,f.ocr_status FROM upload_files f JOIN upload_sessions s ON s.id=f.session_id
    LEFT JOIN library_entries e ON e.library_id=s.library_id AND e.kind='doc' AND e.entry_id='cloud-'||s.id
    WHERE f.id=? AND s.library_id=? AND s.deleted_at IS NULL AND COALESCE(e.deleted,0)=0
    AND s.completed_at IS NOT NULL AND f.uploaded_at IS NOT NULL AND f.role='page' AND f.mime LIKE 'image/%'`,
    String(body.fileId || ''),library);
  if(!file)fail('未找到可恢复的原页。',404);
  if(file.result_path||file.ocr_stage!=='transcribe'||assist&&file.ocr_status!=='pending')return {saved:false};
  const input=body.paragraphs;
  if(!Array.isArray(input)||!input.length||input.length>500||input.some(item=>typeof item!=='string'&&typeof item?.text!=='string'))fail('正文识别结果格式有误。');
  const paragraphs=cleanReadingParagraphs(input.map(item=>{
    const text=(typeof item==='string'?item:item.text).replace(/[\u0000-\u001F\u007F]/g,' ').trim();
    const {scale,box,lineHeight}=item?.ocr||{},ocr={};
    if(Number.isFinite(scale)&&scale>=.35&&scale<=4)ocr.scale=scale;
    if(Array.isArray(box)&&box.length===4&&box.every(n=>Number.isFinite(n)&&n>=0&&n<=12000)&&
      box[0]<box[2]&&box[1]<box[3]&&Number.isFinite(lineHeight)&&lineHeight>=3&&lineHeight<=600){
      ocr.box=box;
      ocr.lineHeight=lineHeight;
    }
    return {kind:'paragraph',text,translation:'',...(Object.keys(ocr).length?{ocr}:{})};
  }));
  const text=paragraphs.map(value=>value.text).join('\n\n');
  if(text.length>50000||!/[A-Za-z]{2}/.test(text))fail('本页没有可保存的正文，或正文超出单页上限。',422);
  const path=`results/${library}/${file.id}/${id()}.json`;
  await writeObject(env,path,{text,paragraphs,source:assist?'local-ocr-assist':'local-ocr'});
  const saved=await run(env,`UPDATE upload_files SET result_path=?,ocr_stage='review',ocr_status='pending',
    ocr_error='',attempts=0,retry_at=0,lease_id=NULL,lease_until=NULL
    WHERE id=? AND role='page' AND ocr_stage='transcribe' AND result_path IS NULL AND (lease_until IS NULL OR lease_until<=?)
    AND (?=0 OR ocr_status='pending')
    AND EXISTS(SELECT 1 FROM upload_sessions s LEFT JOIN library_entries e ON e.library_id=s.library_id AND e.kind='doc' AND e.entry_id='cloud-'||s.id
      WHERE s.id=upload_files.session_id AND s.library_id=? AND s.deleted_at IS NULL AND COALESCE(e.deleted,0)=0)`,
    path,file.id,Date.now(),Number(assist),library);
  if(!saved.meta.changes){await env.BUCKET.delete(path);return {saved:false};}
  await updateSessionState(env,file.session_id);
  return {saved:true};
}
