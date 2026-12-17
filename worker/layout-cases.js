import {run,rows,now,readObject} from './common.js';
import {READING_LAYOUT_VERSION} from '../src/reading-semantics.js';

// Reference the existing private page. Never retain a second copy of the scan.
export async function rememberCase(env,library,file,error){
  try{
    await run(env,`INSERT INTO layout_cases(file_id,library_id,stage,issue,version,observed_at)
      VALUES(?,?,?,?,?,?) ON CONFLICT(file_id) DO UPDATE SET stage=excluded.stage,
      issue=excluded.issue,version=excluded.version,observed_at=excluded.observed_at,
      attempts=layout_cases.attempts+1`,file.id,library,file.ocr_stage,
      String(error.layoutIssue||error.status||'unknown').slice(0,60),READING_LAYOUT_VERSION,now());
  }catch{console.warn('Layout diagnostics unavailable');}
}
export async function exportCases(env,account,body){
  const start=Number.isSafeInteger(body.cursor)&&body.cursor>=0?body.cursor:0;
  const list=await rows(env,`SELECT c.file_id,c.issue,c.attempts,c.version,c.stage,c.observed_at,
    f.queue_order,f.result_path,f.ocr_status FROM layout_cases c
    JOIN upload_files f ON f.id=c.file_id JOIN upload_sessions s ON s.id=f.session_id
    LEFT JOIN library_entries e ON e.library_id=s.library_id AND e.kind='doc' AND e.entry_id='cloud-'||s.id
    WHERE c.library_id=? AND s.library_id=? AND s.deleted_at IS NULL AND coalesce(e.deleted,0)=0
    ORDER BY c.observed_at DESC,c.file_id LIMIT 21 OFFSET ?`,account.library_id,account.library_id,start);
  const cases=[];
  for(const {result_path,...entry} of list.slice(0,20)){
    const page=await readObject(env,result_path,{});
    cases.push({...entry,paragraphs:(page?.paragraphs||[]).map(({kind,text,level,ocr,groupId,boxRole})=>({kind,text,level,ocr,groupId,boxRole}))});
  }
  return {cases,nextCursor:list.length>20?start+20:null};
}
